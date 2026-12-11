#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Audio Workbench 本地轻量服务与阿里云百炼 (DashScope) API 网关
纯 Python 3 标准库实现，零第三方 pip 依赖。
"""

import argparse
import http.client
import json
import math
import mimetypes
import os
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
HISTORY_DIR = BASE_DIR / "history"
TMP_DIR = BASE_DIR / "tmp"
ENV_FILE = BASE_DIR / ".env"

HISTORY_DIR.mkdir(parents=True, exist_ok=True)
TMP_DIR.mkdir(parents=True, exist_ok=True)

SSL_CTX = ssl.create_default_context()

CONFIG_LOCK = threading.Lock()
JOBS_LOCK = threading.Lock()
JOBS = {}


# ==================== 环境变量与配置管理 ====================

def load_dotenv() -> dict:
    cfg = {
        "DASHSCOPE_API_KEY": os.environ.get("DASHSCOPE_API_KEY", "").strip(),
        "DASHSCOPE_BASE_URL": os.environ.get(
            "DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com"
        ).strip().rstrip("/"),
        "PORT": os.environ.get("PORT", "8765").strip(),
    }
    if ENV_FILE.exists():
        try:
            for raw_line in ENV_FILE.read_text(encoding="utf-8").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k in cfg and (v or not cfg[k]):
                    cfg[k] = v
        except Exception as exc:
            print(f"[WARN] 读取 .env 失败: {exc}", file=sys.stderr)
    if not cfg["DASHSCOPE_BASE_URL"]:
        cfg["DASHSCOPE_BASE_URL"] = "https://dashscope.aliyuncs.com"
    cfg["DASHSCOPE_BASE_URL"] = cfg["DASHSCOPE_BASE_URL"].rstrip("/")
    return cfg


APP_CONFIG = load_dotenv()


def save_dotenv(api_key: str, base_url: str) -> None:
    with CONFIG_LOCK:
        if api_key is not None:
            APP_CONFIG["DASHSCOPE_API_KEY"] = api_key.strip()
        if base_url:
            APP_CONFIG["DASHSCOPE_BASE_URL"] = base_url.strip().rstrip("/")

        lines = [
            "# 阿里云百炼 (DashScope) 本地配置（由 Audio Workbench 自动维护）",
            f'DASHSCOPE_API_KEY={APP_CONFIG["DASHSCOPE_API_KEY"]}',
            f'DASHSCOPE_BASE_URL={APP_CONFIG["DASHSCOPE_BASE_URL"]}',
            f'PORT={APP_CONFIG.get("PORT", "8765")}',
            "",
        ]
        ENV_FILE.write_text("\n".join(lines), encoding="utf-8")


def mask_api_key(key: str) -> str:
    if not key:
        return ""
    if len(key) <= 8:
        return key[:2] + "****"
    return f"{key[:4]}****{key[-4:]}"


def get_config_snapshot() -> dict:
    with CONFIG_LOCK:
        key = APP_CONFIG.get("DASHSCOPE_API_KEY", "")
        base_url = APP_CONFIG.get("DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com")
    return {
        "configured": bool(key),
        "masked_key": mask_api_key(key),
        "base_url": base_url,
    }


# ==================== 百炼官方按量单价与费用计算 ====================

ASR_MODEL_NAME = "paraformer-v2"
ASR_PRICE_PER_SEC = 0.00008  # 元 / 秒（中国大陆北京地域官方按量标准价）


def resolve_llm_unit_price(model: str, prompt_tokens: int) -> tuple:
    """
    根据模型名称与单次输入 Token 数返回 (输入单价_元每千Token, 输出单价_元每千Token)。
    阶梯计费采用阿里云百炼整单结算规则。
    """
    m = (model or "qwen-plus").lower()
    pt = max(0, int(prompt_tokens or 0))

    if "max" in m:
        if pt <= 32000:
            return (0.0024, 0.0096)
        if pt <= 128000:
            return (0.0040, 0.0160)
        return (0.0070, 0.0280)

    if "turbo" in m or "flash" in m:
        if pt <= 128000:
            return (0.0003, 0.0006)
        return (0.0006, 0.0012)

    # 默认按 qwen-plus 阶梯单价
    if pt <= 128000:
        return (0.0008, 0.0020)
    if pt <= 256000:
        return (0.0024, 0.0060)
    return (0.0048, 0.0160)


def build_asr_billing(duration_sec: float) -> dict:
    sec = max(0, int(round(duration_sec or 0)))
    cost = round(sec * ASR_PRICE_PER_SEC, 6)
    return {
        "model": ASR_MODEL_NAME,
        "duration_sec": sec,
        "unit_price_per_sec": ASR_PRICE_PER_SEC,
        "cost_rmb": cost,
    }


def build_llm_billing(model: str, prompt_tokens: int, completion_tokens: int) -> dict:
    pt = max(0, int(prompt_tokens or 0))
    ct = max(0, int(completion_tokens or 0))
    in_price, out_price = resolve_llm_unit_price(model, pt)
    in_cost = (pt / 1000.0) * in_price
    out_cost = (ct / 1000.0) * out_price
    total_cost = round(in_cost + out_cost, 6)
    return {
        "model": model or "qwen-plus",
        "prompt_tokens": pt,
        "completion_tokens": ct,
        "total_tokens": pt + ct,
        "input_price_per_1k": in_price,
        "output_price_per_1k": out_price,
        "cost_rmb": total_cost,
    }


def merge_job_billing(existing_billing: dict, asr_billing: dict = None, llm_billing: dict = None) -> dict:
    b = dict(existing_billing or {})
    if asr_billing is not None:
        b["asr"] = asr_billing
    if llm_billing is not None:
        b["llm"] = llm_billing
        prev_llm_sum = float(b.get("llm_cumulative_cost_rmb") or 0.0)
        b["llm_cumulative_cost_rmb"] = round(prev_llm_sum + float(llm_billing.get("cost_rmb") or 0.0), 6)
        b["llm_run_count"] = int(b.get("llm_run_count") or 0) + 1

    asr_cost = float((b.get("asr") or {}).get("cost_rmb") or 0.0)
    llm_cost = float((b.get("llm") or {}).get("cost_rmb") or 0.0)
    llm_cum = float(b.get("llm_cumulative_cost_rmb") or llm_cost)
    b["total_cost_rmb"] = round(asr_cost + llm_cost, 6)
    b["cumulative_cost_rmb"] = round(asr_cost + llm_cum, 6)
    return b


# ==================== 本地历史转录管理 ====================

def save_job_cache(job_data: dict) -> None:
    job_id = job_data["job_id"]
    history_path = HISTORY_DIR / f"{job_id}.json"
    persist = {
        "job_id": job_id,
        "filename": job_data.get("filename", ""),
        "filesize": job_data.get("filesize", 0),
        "created_at": job_data.get("created_at", ""),
        "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "status": job_data.get("status", "COMPLETED"),
        "elapsed_sec": job_data.get("elapsed_sec", 0),
        "parameters": job_data.get("parameters", {}),
        "transcript": job_data.get("transcript"),
        "summary": job_data.get("summary", ""),
        "summary_meta": job_data.get("summary_meta", {}),
        "billing": job_data.get("billing", {}),
    }
    tmp_path = HISTORY_DIR / f".{job_id}.json.tmp"
    tmp_path.write_text(json.dumps(persist, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp_path.replace(history_path)


def load_cached_job(job_id: str):
    safe_id = "".join(c for c in job_id if c.isalnum() or c in ("-", "_"))
    history_path = HISTORY_DIR / f"{safe_id}.json"
    if not history_path.exists():
        return None
    try:
        return json.loads(history_path.read_text(encoding="utf-8"))
    except Exception:
        return None


def list_history_records() -> list:
    records = []
    for p in HISTORY_DIR.glob("*.json"):
        if p.name.startswith("."):
            continue
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            tx = data.get("transcript") or {}
            billing = data.get("billing") or {}
            records.append({
                "job_id": data.get("job_id"),
                "filename": data.get("filename", "未命名音频"),
                "filesize": data.get("filesize", 0),
                "created_at": data.get("created_at", ""),
                "updated_at": data.get("updated_at", ""),
                "duration_ms": tx.get("duration_ms", 0),
                "sentence_count": len(tx.get("sentences") or []),
                "speaker_count": len(tx.get("speakers") or {}),
                "has_summary": bool(data.get("summary")),
                "total_cost_rmb": billing.get("cumulative_cost_rmb", billing.get("total_cost_rmb", 0.0)),
            })
        except Exception:
            continue
    records.sort(key=lambda r: r.get("created_at", ""), reverse=True)
    return records[:30]


def delete_history_record(job_id: str) -> bool:
    safe_id = "".join(c for c in job_id if c.isalnum() or c in ("-", "_"))
    history_path = HISTORY_DIR / f"{safe_id}.json"
    with JOBS_LOCK:
        JOBS.pop(safe_id, None)
    if history_path.exists():
        history_path.unlink()
        return True
    return False


# ==================== 百炼 HTTP / OSS 工具函数 ====================

def http_json_request(url: str, method: str = "GET", headers: dict = None, payload: dict = None, timeout: int = 45) -> dict:
    req_headers = {"Accept": "application/json"}
    if headers:
        req_headers.update(headers)
    body = None
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req_headers.setdefault("Content-Type", "application/json")

    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        err_body = ""
        try:
            err_body = err.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        detail = err_body
        try:
            parsed = json.loads(err_body)
            detail = parsed.get("message") or parsed.get("error", {}).get("message") or err_body
        except Exception:
            pass
        raise RuntimeError(f"百炼接口返回 HTTP {err.code}: {detail}") from err
    except urllib.error.URLError as err:
        raise RuntimeError(f"网络连接失败: {err.reason}") from err


def upload_to_dashscope_oss(policy_data: dict, file_path: Path, original_filename: str, on_progress=None) -> str:
    """
    流式 Multipart 上传本地音频至百炼 48h 免费临时 OSS，按 64KB 分块实时回调上传百分比。
    注意：阿里云 OSS PostObject 要求 file 字段必须位于表单最后一个字段。
    """
    ext = Path(original_filename).suffix.lower() or ".m4a"
    if not ext.startswith(".") or len(ext) > 10:
        ext = ".m4a"
    safe_name = f"{uuid.uuid4().hex[:10]}{ext}"
    upload_dir = policy_data["upload_dir"].strip("/")
    object_key = f"{upload_dir}/{safe_name}"

    fields = [
        ("OSSAccessKeyId", str(policy_data["oss_access_key_id"])),
        ("Signature", str(policy_data["signature"])),
        ("policy", str(policy_data["policy"])),
    ]
    if "x_oss_object_acl" in policy_data and policy_data["x_oss_object_acl"] is not None:
        fields.append(("x-oss-object-acl", str(policy_data["x_oss_object_acl"])))
    if "x_oss_forbid_overwrite" in policy_data and policy_data["x_oss_forbid_overwrite"] is not None:
        fields.append(("x-oss-forbid-overwrite", str(policy_data["x_oss_forbid_overwrite"])))
    fields.extend([
        ("key", object_key),
        ("success_action_status", "200"),
    ])

    boundary = f"----AudioWorkbenchBoundary{uuid.uuid4().hex}"
    prefix_parts = []
    for k, v in fields:
        prefix_parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{k}"\r\n\r\n'
            f"{v}\r\n"
        )
    content_type = mimetypes.guess_type(safe_name)[0] or "application/octet-stream"
    prefix_parts.append(
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{safe_name}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n"
    )
    prefix_bytes = "".join(prefix_parts).encode("utf-8")
    suffix_bytes = f"\r\n--{boundary}--\r\n".encode("utf-8")

    file_size = file_path.stat().st_size
    total_length = len(prefix_bytes) + file_size + len(suffix_bytes)

    parsed_url = urllib.parse.urlparse(policy_data["upload_host"])
    host = parsed_url.netloc
    path = parsed_url.path or "/"
    if parsed_url.query:
        path = f"{path}?{parsed_url.query}"

    is_https = parsed_url.scheme.lower() == "https"
    conn = (
        http.client.HTTPSConnection(host, timeout=180, context=SSL_CTX)
        if is_https
        else http.client.HTTPConnection(host, timeout=180)
    )
    try:
        conn.putrequest("POST", path)
        conn.putheader("Content-Type", f"multipart/form-data; boundary={boundary}")
        conn.putheader("Content-Length", str(total_length))
        conn.putheader("User-Agent", "AudioWorkbench/1.0")
        conn.endheaders()

        conn.send(prefix_bytes)
        sent = 0
        chunk_size = 65536
        with file_path.open("rb") as fp:
            while True:
                buf = fp.read(chunk_size)
                if not buf:
                    break
                conn.send(buf)
                sent += len(buf)
                if on_progress and file_size > 0:
                    on_progress(min(99.5, round(sent * 100.0 / file_size, 1)))

        conn.send(suffix_bytes)
        resp = conn.getresponse()
        resp_body = resp.read().decode("utf-8", errors="replace")
        if resp.status not in (200, 201, 204):
            raise RuntimeError(f"上传临时存储失败 (HTTP {resp.status}): {resp_body[:300]}")
        if on_progress:
            on_progress(100.0)
    finally:
        conn.close()

    return f"oss://{object_key}"


def normalize_paraformer_result(raw_json: dict, diarization_enabled: bool) -> dict:
    """将百炼 paraformer-v2 transcription_url 的 JSON 结果标准化为统一句子列表。"""
    transcripts = (
        raw_json.get("transcripts")
        or (raw_json.get("transcription") or {}).get("transcripts")
        or []
    )
    raw_sentences = []
    full_texts = []
    for ch in transcripts:
        if ch.get("text"):
            full_texts.append(ch["text"])
        for s in ch.get("sentences") or []:
            text = (s.get("text") or "").strip()
            if not text:
                continue
            raw_sentences.append(s)

    raw_sentences.sort(key=lambda s: int(s.get("begin_time", 0)))

    has_any_speaker = any(s.get("speaker_id") is not None for s in raw_sentences) and diarization_enabled
    unique_spk_ids = sorted(
        {str(s.get("speaker_id")) for s in raw_sentences if s.get("speaker_id") is not None},
        key=lambda x: int(x) if x.lstrip("-").isdigit() else x,
    )

    speakers = {}
    if has_any_speaker:
        for idx, spk_key in enumerate(unique_spk_ids):
            speakers[spk_key] = f"说话人 {idx + 1}"
    else:
        speakers["0"] = "主讲人"

    sentences = []
    max_end_ms = 0
    for idx, s in enumerate(raw_sentences):
        begin_ms = int(s.get("begin_time", 0))
        end_ms = int(s.get("end_time", begin_ms))
        if end_ms > max_end_ms:
            max_end_ms = end_ms
        spk_key = str(s.get("speaker_id")) if (has_any_speaker and s.get("speaker_id") is not None) else "0"
        if spk_key not in speakers:
            speakers[spk_key] = f"说话人 {len(speakers) + 1}"
        sentences.append({
            "id": idx + 1,
            "begin_time": begin_ms,
            "end_time": end_ms,
            "speaker_id": spk_key,
            "text": (s.get("text") or "").strip(),
        })

    props = raw_json.get("properties") or {}
    duration_ms = int(props.get("original_duration_in_milliseconds") or max_end_ms or 0)
    full_text = "\n".join(full_texts).strip() or "".join(item["text"] for item in sentences)

    return {
        "duration_ms": duration_ms,
        "has_speaker": has_any_speaker,
        "speakers": speakers,
        "sentences": sentences,
        "full_text": full_text,
    }


# ==================== 后台转写任务执行器 ====================

def update_job(job_id: str, **kwargs) -> None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return
        job.update(kwargs)
        job["elapsed_sec"] = round(time.time() - job["start_ts"], 1)


def run_transcription_worker(job_id: str, temp_audio_path: Path) -> None:
    try:
        with CONFIG_LOCK:
            api_key = APP_CONFIG.get("DASHSCOPE_API_KEY", "").strip()
            base_url = APP_CONFIG.get("DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com").rstrip("/")

        if not api_key:
            raise RuntimeError("尚未配置 DASHSCOPE_API_KEY，请先点击右上角「API Key」按钮完成配置。")

        with JOBS_LOCK:
            job_snapshot = dict(JOBS[job_id])
        params = job_snapshot["parameters"]
        filename = job_snapshot["filename"]

        # Step 1: 获取百炼 48h 临时存储凭证
        update_job(job_id, status="UPLOADING", step=1, step_text="正在获取百炼临时加密存储凭证...", upload_progress=0.0)
        policy_url = f"{base_url}/api/v1/uploads?action=getPolicy&model=paraformer-v2"
        policy_resp = http_json_request(
            policy_url,
            method="GET",
            headers={"Authorization": f"Bearer {api_key}"},
            timeout=30,
        )
        policy_data = policy_resp.get("data")
        if not policy_data or "upload_host" not in policy_data:
            raise RuntimeError(f"获取上传凭证异常: {json.dumps(policy_resp, ensure_ascii=False)}")

        # Step 2: 流式上传至临时 OSS
        update_job(job_id, status="UPLOADING", step=1, step_text="正在上传音频至百炼临时存储...")

        def on_upload_progress(pct: float):
            update_job(job_id, upload_progress=pct, step_text=f"正在上传音频至百炼临时存储 ({pct:.0f}%)...")

        oss_url = upload_to_dashscope_oss(policy_data, temp_audio_path, filename, on_progress=on_upload_progress)
        upload_done_sec = round(time.time() - job_snapshot["start_ts"], 1)

        # Step 3: 提交 paraformer-v2 异步转写任务
        update_job(
            job_id,
            status="TRANSCRIBING",
            step=2,
            upload_progress=100.0,
            upload_sec=upload_done_sec,
            step_text="正在提交 Paraformer-v2 云端转写任务...",
        )

        asr_params = {"disfluency_removal_enabled": False}
        lang_hints = params.get("language_hints") or ["zh", "en"]
        if lang_hints:
            asr_params["language_hints"] = lang_hints

        diarization = bool(params.get("diarization_enabled", True))
        if diarization:
            asr_params["diarization_enabled"] = True
            spk_count = int(params.get("speaker_count") or 0)
            if 2 <= spk_count <= 100:
                asr_params["speaker_count"] = spk_count

        submit_resp = http_json_request(
            f"{base_url}/api/v1/services/audio/asr/transcription",
            method="POST",
            headers={
                "Authorization": f"Bearer {api_key}",
                "X-DashScope-Async": "enable",
                "X-DashScope-OssResourceResolve": "enable",
            },
            payload={
                "model": "paraformer-v2",
                "input": {"file_urls": [oss_url]},
                "parameters": asr_params,
            },
            timeout=30,
        )

        task_id = (submit_resp.get("output") or {}).get("task_id")
        if not task_id:
            raise RuntimeError(f"转写任务提交失败: {json.dumps(submit_resp, ensure_ascii=False)}")

        update_job(job_id, task_id=task_id, cloud_status="PENDING", step_text="云端任务排队中 (PENDING)...")

        # Step 3b: 轮询任务状态
        transcription_url = None
        billed_asr_seconds = None
        while True:
            time.sleep(2.0)
            task_resp = http_json_request(
                f"{base_url}/api/v1/tasks/{task_id}",
                method="GET",
                headers={"Authorization": f"Bearer {api_key}"},
                timeout=30,
            )
            output = task_resp.get("output") or {}
            usage_block = task_resp.get("usage") or output.get("usage") or {}
            if usage_block.get("duration") is not None:
                billed_asr_seconds = float(usage_block["duration"])
            t_status = output.get("task_status") or "UNKNOWN"
            update_job(
                job_id,
                cloud_status=t_status,
                step_text=(
                    "云端集群正在极速转写与分离说话人..."
                    if t_status == "RUNNING"
                    else f"云端任务状态: {t_status}"
                ),
            )

            if t_status == "SUCCEEDED":
                results = output.get("results") or []
                if not results:
                    raise RuntimeError("云端任务完成但未返回结果列表。")
                first = results[0]
                if first.get("subtask_status") != "SUCCEEDED":
                    msg = first.get("message") or first.get("code") or "子任务失败"
                    raise RuntimeError(f"音频转写子任务失败: {msg}")
                transcription_url = first.get("transcription_url")
                if not transcription_url:
                    raise RuntimeError("未获取到 transcription_url 结果链接。")
                break

            if t_status in ("FAILED", "CANCELED"):
                err_msg = output.get("message") or output.get("code") or "云端转写任务失败"
                results = output.get("results") or []
                if results and results[0].get("message"):
                    err_msg = f"{err_msg} ({results[0].get('message')})"
                raise RuntimeError(f"百炼转写失败: {err_msg}")

        # Step 4: 拉取并标准化句子级 JSON 结果，落盘缓存
        update_job(job_id, status="PARSING", step=3, step_text="正在解析毫秒级时间戳与说话人标签...")
        raw_result = http_json_request(transcription_url, method="GET", timeout=60)
        normalized = normalize_paraformer_result(raw_result, diarization_enabled=diarization)

        if billed_asr_seconds is None:
            billed_asr_seconds = math.ceil((normalized.get("duration_ms") or 0) / 1000.0)
        asr_billing = build_asr_billing(billed_asr_seconds)
        job_billing = merge_job_billing({}, asr_billing=asr_billing)

        update_job(
            job_id,
            status="COMPLETED",
            step=4,
            step_text="转录完成",
            transcript=normalized,
            billing=job_billing,
        )
        with JOBS_LOCK:
            done_snapshot = dict(JOBS[job_id])
        save_job_cache(done_snapshot)

    except Exception as exc:
        update_job(
            job_id,
            status="FAILED",
            error=str(exc),
            step_text=f"处理失败: {exc}",
        )
    finally:
        try:
            if temp_audio_path.exists():
                temp_audio_path.unlink()
        except Exception:
            pass


# ==================== AI 总结提示词模板 ====================

SUMMARY_TEMPLATES = {
    "meeting": (
        "你是一位资深会议纪要专家。请根据下方带时间戳和说话人的语音转录逐字稿，输出一份结构清晰、重点突出、忠实于原意的 Markdown 会议纪要。\n"
        "请严格包含以下章节：\n"
        "### 一句话摘要\n"
        "用 1~2 句话概括本次录音的核心主题与最终结果。\n\n"
        "### 一、 核心结论与决议\n"
        "以无序列表提炼已拍板的结论、关键共识或决定。\n\n"
        "### 二、 分议题讨论要点\n"
        "按讨论议题归类梳理各方核心观点与关键细节。**必须在每个议题标题或关键论点后附上对应的原始时间戳锚点（格式严格为 `[MM:SS]` 或 `[HH:MM:SS]`）**，以便读者点击回听原话。\n\n"
        "### 三、 待办事项 (Action Items)\n"
        "若涉及后续行动，请用 Markdown 表格输出：`待办事项 | 负责人 | 时间节点/备注`（若未明确提及负责人或时间可写“待定”，切勿编造）。\n\n"
        "### 四、 待确认问题与风险\n"
        "列出讨论中悬而未决的分歧、依赖项或风险提示（若无则简要注明“暂无明显遗留风险”）。"
    ),
    "interview": (
        "你是一位资深访谈分析与内容主编。请根据下方带时间戳和说话人的对话逐字稿，输出结构化的 Markdown 访谈梳理报告：\n"
        "### 一句话核心洞察\n"
        "概括本次访谈最有价值的洞察或背景。\n\n"
        "### 一、 核心观点提炼\n"
        "提炼受访者/对话各方的核心论点与支撑依据，并在关键处标注原始时间戳（格式严格为 `[MM:SS]` 或 `[HH:MM:SS]`）。\n\n"
        "### 二、 主题脉络分段梳理\n"
        "按对话推进的主题脉络，分段归纳问答/交流重点（附 `[MM:SS]` 时间锚点）。\n\n"
        "### 三、 关键事实、数据与金句摘录\n"
        "摘录对话中有代表性的具体案例、数据指标或高价值原话表达（附说话人与 `[MM:SS]`）。"
    ),
    "lecture": (
        "你是一位高效学习与知识整理专家。请根据下方带时间戳的课程/分享逐字稿，整理一份层次分明的 Markdown 学习笔记：\n"
        "### 内容导读\n"
        "用简明语言概括本次分享的主题、目标与核心收获。\n\n"
        "### 一、 知识框架与章节大纲\n"
        "按逻辑模块梳理讲授脉络，在每个章节标题旁标注起始时间戳（格式严格为 `[MM:SS]` 或 `[HH:MM:SS]`）。\n\n"
        "### 二、 核心概念与方法论拆解\n"
        "深入拆解分享中讲解的关键概念、原理、步骤或实践经验。\n\n"
        "### 三、 重点回顾与行动启发\n"
        "提炼最值得记忆的 3~5 条核心要点。"
    ),
}


# ==================== HTTP 请求处理器 ====================

class WorkbenchHTTPHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # 过滤高频轮询日志，保持终端清爽
        if self.path.startswith("/api/jobs/") and self.command == "GET":
            return
        sys.stdout.write(f"[{self.log_date_time_string()}] {fmt % args}\n")

    def send_json(self, data: dict, status: int = 200) -> None:
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        return json.loads(raw) if raw else {}

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path

        if route == "/api/config":
            return self.send_json(get_config_snapshot())

        if route == "/api/history":
            recs = list_history_records()
            cum_cost = round(sum(float(r.get("total_cost_rmb") or 0.0) for r in recs), 6)
            return self.send_json({"records": recs, "cumulative_cost_rmb": cum_cost})

        if route.startswith("/api/jobs/"):
            job_id = route.split("/api/jobs/", 1)[1].strip("/")
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if job:
                    snap = dict(job)
                    if snap["status"] in ("UPLOADING", "TRANSCRIBING", "PARSING"):
                        snap["elapsed_sec"] = round(time.time() - snap["start_ts"], 1)
                    snap.pop("start_ts", None)
                    return self.send_json(snap)

            cached = load_cached_job(job_id)
            if cached:
                return self.send_json(cached)
            return self.send_json({"error": "未找到该任务记录"}, status=404)

        return self.serve_static(route)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path
        if route.startswith("/api/history/"):
            job_id = route.split("/api/history/", 1)[1].strip("/")
            deleted = delete_history_record(job_id)
            return self.send_json({"deleted": deleted})
        return self.send_json({"error": "未知接口"}, status=404)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path

        if route == "/api/config":
            return self.handle_save_config()

        if route == "/api/jobs":
            return self.handle_create_job(parsed.query)

        if route.startswith("/api/jobs/") and route.endswith("/speakers"):
            job_id = route[len("/api/jobs/") : -len("/speakers")].strip("/")
            return self.handle_rename_speakers(job_id)

        if route == "/api/summarize":
            return self.handle_stream_summarize()

        return self.send_json({"error": "未知接口"}, status=404)

    def handle_save_config(self):
        try:
            body = self.read_json_body()
            api_key = body.get("api_key")
            base_url = body.get("base_url") or APP_CONFIG.get("DASHSCOPE_BASE_URL")
            if api_key is not None and not api_key.strip():
                save_dotenv("", base_url)
            else:
                save_dotenv(api_key if api_key is not None else APP_CONFIG.get("DASHSCOPE_API_KEY", ""), base_url)
            return self.send_json(get_config_snapshot())
        except Exception as exc:
            return self.send_json({"error": f"保存配置失败: {exc}"}, status=400)

    def handle_create_job(self, query_string: str):
        with CONFIG_LOCK:
            has_key = bool(APP_CONFIG.get("DASHSCOPE_API_KEY", "").strip())
        if not has_key:
            self.close_connection = True
            return self.send_json(
                {"error": "尚未配置 DASHSCOPE_API_KEY，请先点击右上角配置 API Key。"},
                status=400,
            )

        qs = urllib.parse.parse_qs(query_string)
        filename = (qs.get("filename", ["audio.m4a"])[0] or "audio.m4a").strip()
        diarization = qs.get("diarization", ["true"])[0].lower() != "false"
        speaker_count = int(qs.get("speaker_count", ["0"])[0] or "0")
        lang_raw = (qs.get("language_hints", ["zh,en"])[0] or "").strip()
        language_hints = [x.strip() for x in lang_raw.split(",") if x.strip()] if lang_raw != "auto" else []

        content_length = int(self.headers.get("Content-Length", "0"))
        if content_length <= 0:
            return self.send_json({"error": "未接收到音频文件数据"}, status=400)

        job_id = datetime.now().strftime("%Y%m%d_%H%M%S") + "_" + uuid.uuid4().hex[:6]
        ext = Path(filename).suffix.lower() or ".m4a"
        if not ext.startswith(".") or len(ext) > 10:
            ext = ".m4a"
        temp_path = TMP_DIR / f"{job_id}{ext}"

        remaining = content_length
        chunk_size = 262144
        try:
            with temp_path.open("wb") as out_fp:
                while remaining > 0:
                    data = self.rfile.read(min(chunk_size, remaining))
                    if not data:
                        break
                    out_fp.write(data)
                    remaining -= len(data)
        except Exception as exc:
            if temp_path.exists():
                temp_path.unlink()
            return self.send_json({"error": f"接收本地音频流失败: {exc}"}, status=500)

        job_record = {
            "job_id": job_id,
            "filename": filename,
            "filesize": content_length,
            "created_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "start_ts": time.time(),
            "elapsed_sec": 0.0,
            "status": "UPLOADING",
            "step": 1,
            "step_text": "已接收音频，准备上传至百炼临时存储...",
            "upload_progress": 0.0,
            "cloud_status": "",
            "parameters": {
                "diarization_enabled": diarization,
                "speaker_count": speaker_count,
                "language_hints": language_hints,
            },
            "transcript": None,
            "summary": "",
            "summary_meta": {},
            "billing": {},
            "error": "",
        }
        with JOBS_LOCK:
            JOBS[job_id] = job_record

        worker = threading.Thread(
            target=run_transcription_worker,
            args=(job_id, temp_path),
            daemon=True,
        )
        worker.start()

        return self.send_json({"job_id": job_id})

    def handle_rename_speakers(self, job_id: str):
        try:
            body = self.read_json_body()
            new_speakers = body.get("speakers") or {}
            updated = None
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if job and job.get("transcript"):
                    job["transcript"]["speakers"].update(new_speakers)
                    updated = dict(job)
            if updated:
                save_job_cache(updated)
                return self.send_json({"speakers": updated["transcript"]["speakers"]})

            cached = load_cached_job(job_id)
            if cached and cached.get("transcript"):
                cached["transcript"]["speakers"].update(new_speakers)
                save_job_cache(cached)
                return self.send_json({"speakers": cached["transcript"]["speakers"]})

            return self.send_json({"error": "未找到对应的转录记录"}, status=404)
        except Exception as exc:
            return self.send_json({"error": f"更新说话人失败: {exc}"}, status=400)

    def handle_stream_summarize(self):
        try:
            body = self.read_json_body()
        except Exception as exc:
            return self.send_json({"error": f"请求体格式错误: {exc}"}, status=400)

        with CONFIG_LOCK:
            api_key = APP_CONFIG.get("DASHSCOPE_API_KEY", "").strip()
            base_url = APP_CONFIG.get("DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com").rstrip("/")

        if not api_key:
            return self.send_json({"error": "尚未配置 DASHSCOPE_API_KEY"}, status=400)

        transcript_text = (body.get("transcript_text") or "").strip()
        if not transcript_text:
            return self.send_json({"error": "逐字稿内容为空，无法生成总结"}, status=400)

        model = (body.get("model") or "qwen-plus").strip()
        template_key = (body.get("template") or "meeting").strip()
        custom_prompt = (body.get("custom_prompt") or "").strip()
        job_id = (body.get("job_id") or "").strip()

        system_prompt = SUMMARY_TEMPLATES.get(template_key, SUMMARY_TEMPLATES["meeting"])
        user_sections = []
        if custom_prompt:
            user_sections.append(f"【用户额外侧重要求（请优先满足）】：\n{custom_prompt}\n")
        user_sections.append(f"【音频转录逐字稿】：\n{transcript_text}")
        user_content = "\n".join(user_sections)

        llm_url = f"{base_url}/compatible-mode/v1/chat/completions"
        llm_payload = json.dumps(
            {
                "model": model,
                "stream": True,
                "stream_options": {"include_usage": True},
                "temperature": 0.3,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_content},
                ],
            },
            ensure_ascii=False,
        ).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        self.close_connection = True

        def send_sse(obj: dict):
            frame = f"data: {json.dumps(obj, ensure_ascii=False)}\n\n".encode("utf-8")
            self.wfile.write(frame)
            self.wfile.flush()

        req = urllib.request.Request(
            llm_url,
            data=llm_payload,
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            },
            method="POST",
        )

        collected = []
        llm_usage = {}
        try:
            with urllib.request.urlopen(req, timeout=180, context=SSL_CTX) as resp:
                for raw_line in resp:
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line or not line.startswith("data:"):
                        continue
                    data_str = line[5:].strip()
                    if data_str == "[DONE]":
                        break
                    try:
                        pkt = json.loads(data_str)
                    except Exception:
                        continue
                    if pkt.get("usage"):
                        llm_usage = pkt["usage"]
                    choices = pkt.get("choices") or []
                    if not choices:
                        continue
                    delta = (choices[0].get("delta") or {}).get("content") or ""
                    if delta:
                        collected.append(delta)
                        send_sse({"type": "delta", "content": delta})

            full_summary = "".join(collected).strip()
            prompt_tokens = int(llm_usage.get("prompt_tokens") or 0)
            completion_tokens = int(llm_usage.get("completion_tokens") or 0)
            # 若上游未返回 usage，按字符近似兜底估算并标记 estimated=True
            is_estimated = False
            if prompt_tokens == 0 and completion_tokens == 0 and full_summary:
                is_estimated = True
                prompt_tokens = max(1, int(len(system_prompt + user_content) * 0.65))
                completion_tokens = max(1, int(len(full_summary) * 0.65))

            llm_billing = build_llm_billing(model, prompt_tokens, completion_tokens)
            llm_billing["estimated"] = is_estimated
            final_billing = merge_job_billing({}, llm_billing=llm_billing)

            if job_id and full_summary:
                summary_meta = {
                    "model": model,
                    "template": template_key,
                    "custom_prompt": custom_prompt,
                    "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                }
                saved = False
                with JOBS_LOCK:
                    job = JOBS.get(job_id)
                    if job:
                        job["summary"] = full_summary
                        job["summary_meta"] = summary_meta
                        job["billing"] = merge_job_billing(job.get("billing"), llm_billing=llm_billing)
                        final_billing = job["billing"]
                        save_job_cache(dict(job))
                        saved = True
                if not saved:
                    cached = load_cached_job(job_id)
                    if cached:
                        cached["summary"] = full_summary
                        cached["summary_meta"] = summary_meta
                        cached["billing"] = merge_job_billing(cached.get("billing"), llm_billing=llm_billing)
                        final_billing = cached["billing"]
                        save_job_cache(cached)

            send_sse({"type": "done", "billing": final_billing})

        except urllib.error.HTTPError as err:
            err_text = ""
            try:
                err_text = err.read().decode("utf-8", errors="replace")
                parsed = json.loads(err_text)
                err_text = parsed.get("error", {}).get("message") or parsed.get("message") or err_text
            except Exception:
                pass
            send_sse({"type": "error", "message": f"千问接口错误 (HTTP {err.code}): {err_text}"})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            try:
                send_sse({"type": "error", "message": f"生成总结异常: {exc}"})
            except Exception:
                pass

    def serve_static(self, route: str):
        rel = "index.html" if route in ("", "/") else route.lstrip("/")
        target = (STATIC_DIR / rel).resolve()
        if not str(target).startswith(str(STATIC_DIR.resolve())) or not target.is_file():
            return self.send_json({"error": "资源不存在"}, status=404)

        mime, _ = mimetypes.guess_type(str(target))
        if target.suffix == ".js":
            mime = "application/javascript; charset=utf-8"
        elif target.suffix == ".css":
            mime = "text/css; charset=utf-8"
        elif target.suffix == ".html":
            mime = "text/html; charset=utf-8"

        content = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(content)


# ==================== 启动入口 ====================

def pick_available_port(host: str, preferred_port: int) -> int:
    for p in range(preferred_port, preferred_port + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind((host, p))
                return p
            except OSError:
                continue
    return preferred_port


def main():
    parser = argparse.ArgumentParser(description="Audio Workbench 本地服务")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址 (默认 127.0.0.1)")
    parser.add_argument(
        "--port",
        type=int,
        default=int(APP_CONFIG.get("PORT") or 8765),
        help="监听端口 (默认 8765)",
    )
    parser.add_argument("--open", action="store_true", help="启动后自动在默认浏览器打开页面")
    args = parser.parse_args()

    port = pick_available_port(args.host, args.port)
    server = ThreadingHTTPServer((args.host, port), WorkbenchHTTPHandler)
    url = f"http://{args.host}:{port}"

    cfg = get_config_snapshot()
    key_hint = f"已配置 ({cfg['masked_key']})" if cfg["configured"] else "未配置（可在网页右上角设置）"

    print(f"🚀 Audio Workbench 已启动: {url}")
    print(f"🔑 百炼 API Key 状态: {key_hint}")
    print(f"📂 本地历史转录目录: {HISTORY_DIR}")
    print("按 Ctrl+C 可停止服务。\n")

    if args.open:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止 Audio Workbench 服务。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
