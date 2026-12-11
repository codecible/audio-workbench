/* Audio Workbench 前端交互核心逻辑（原生 ES6，零构建依赖） */
(function () {
  'use strict';

  const SPEAKER_COLORS = [
    'var(--spk-0)',
    'var(--spk-1)',
    'var(--spk-2)',
    'var(--spk-3)',
    'var(--spk-4)',
    'var(--spk-5)',
  ];

  const state = {
    config: { configured: false, masked_key: '', base_url: 'https://dashscope.aliyuncs.com' },
    selectedFile: null,
    objectUrl: null,
    hasAudioMounted: false,
    jobId: null,
    pollTimer: null,
    filename: '',
    filesize: 0,
    transcript: null, // { duration_ms, has_speaker, speakers, sentences, full_text }
    viewMode: 'sentence', // 'sentence' | 'merged'
    searchKeyword: '',
    activeSentenceId: null,
    selectedTemplate: 'meeting',
    autoSummaryMode: 'meeting',
    summaryMarkdown: '',
    billing: {},
    summaryAbortCtrl: null,
    editingSpeakerId: null,
    pendingDeleteJobId: null,
    pendingDeleteFilename: '',
  };

  // DOM 快捷获取
  const $ = (id) => document.getElementById(id);
  const audio = $('audio-engine');

  // ==================== 工具函数 ====================

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function formatTimeSec(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function formatMs(ms) {
    return formatTimeSec((ms || 0) / 1000);
  }

  function formatSrtTime(ms) {
    const totalMs = Math.max(0, Math.floor(ms || 0));
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const rem = totalMs % 1000;
    return (
      String(h).padStart(2, '0') +
      ':' +
      String(m).padStart(2, '0') +
      ':' +
      String(s).padStart(2, '0') +
      ',' +
      String(rem).padStart(3, '0')
    );
  }

  function parseTimestampToSec(ts) {
    const parts = ts.split(':').map((n) => parseInt(n, 10));
    if (parts.some(isNaN)) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
  }

  function formatRmb(val) {
    const n = Number(val || 0);
    if (n === 0) return '¥0.0000';
    return '¥' + (n >= 0.01 ? n.toFixed(4) : n.toFixed(6));
  }

  function defaultModelPrices(modelName) {
    const m = String(modelName || 'qwen-plus').toLowerCase();
    if (m.includes('max')) return { inPrice: 0.0024, outPrice: 0.0096 };
    if (m.includes('turbo') || m.includes('flash')) return { inPrice: 0.0003, outPrice: 0.0006 };
    return { inPrice: 0.0008, outPrice: 0.0020 };
  }

  function renderBillingBanner(isSummaryStreaming) {
    const line1 = $('billing-line-1');
    const line2 = $('billing-line-2');
    if (!line1 || !line2) return;

    const b = state.billing || {};
    const asr = b.asr || null;
    const llm = b.llm || null;

    const asrCost = asr ? Number(asr.cost_rmb || 0) : 0;
    const llmCost = llm ? Number(llm.cost_rmb || 0) : 0;
    const totalCost = asrCost + llmCost;

    const parts = [];
    parts.push(`<span>本次消耗预估：<strong class="billing-total-pill">${formatRmb(totalCost)}</strong></span>`);

    if (asr) {
      parts.push(
        `<span>语音转写：<strong>${Number(asr.duration_sec || 0).toLocaleString()} 秒</strong> (${formatRmb(asrCost)})</span>`
      );
    }

    if (isSummaryStreaming) {
      parts.push('<span>AI 总结：流式计量中...</span>');
    } else if (llm) {
      const estTag = llm.estimated ? ' (近似估算)' : '';
      parts.push(
        `<span>AI 总结 (${escapeHtml(llm.model)})：输入 <strong>${Number(llm.prompt_tokens || 0).toLocaleString()}</strong> / 输出 <strong>${Number(llm.completion_tokens || 0).toLocaleString()}</strong> Tokens (${formatRmb(llmCost)}${estTag})</span>`
      );
    } else {
      parts.push('<span class="muted-xs">AI 总结：尚未执行 (¥0.0000)</span>');
    }

    if ((b.llm_run_count || 0) > 1 && b.cumulative_cost_rmb) {
      parts.push(
        `<span class="muted-xs">（含 ${b.llm_run_count} 次总结累计 ${formatRmb(b.cumulative_cost_rmb)}）</span>`
      );
    }

    line1.innerHTML = parts.join('<span class="billing-sep">｜</span>');

    // 第二行：固定展示模型计费单价
    const asrUnit = asr ? Number(asr.unit_price_per_sec || 0.00008) : 0.00008;
    const activeModel = llm ? llm.model : ($('sum-model') ? $('sum-model').value : 'qwen-plus');
    const fallbackPrices = defaultModelPrices(activeModel);
    const inUnit = llm ? Number(llm.input_price_per_1k) : fallbackPrices.inPrice;
    const outUnit = llm ? Number(llm.output_price_per_1k) : fallbackPrices.outPrice;

    line2.textContent =
      `单价明细：paraformer-v2 ¥${asrUnit.toFixed(5)}/秒 ｜ ` +
      `${activeModel} 输入 ¥${inUnit.toFixed(4)}/千Tokens · 输出 ¥${outUnit.toFixed(4)}/千Tokens（百炼按量折前标准价）`;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function speakerColor(spkKey) {
    const idx = Math.abs(parseInt(spkKey, 10) || 0) % SPEAKER_COLORS.length;
    return SPEAKER_COLORS[idx];
  }

  function speakerName(spkKey) {
    const map = (state.transcript && state.transcript.speakers) || {};
    return map[spkKey] || `说话人 ${Number(spkKey) + 1}`;
  }

  // ==================== 轻量安全 GFM Markdown 渲染器（支持时间戳点击跳音） ====================

  function renderInlineMd(rawText) {
    let text = escapeHtml(rawText);
    // 行内代码
    text = text.replace(/`([^`]+)`/g, '<code>$1</code>');
    // 粗体与斜体
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    // 时间戳锚点 [MM:SS] 或 [HH:MM:SS] 转为可点击跳音按钮
    text = text.replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, (match, ts) => {
      const sec = parseTimestampToSec(ts);
      if (sec === null) return match;
      return `<button type="button" class="ts-jump-btn" data-sec="${sec}" title="点击跳转到音频 ${ts}">[${ts}]</button>`;
    });
    return text;
  }

  function renderMarkdown(md) {
    if (!md || !md.trim()) return '';
    const lines = md.replace(/\r\n/g, '\n').split('\n');
    const html = [];
    let inCode = false;
    let codeBuf = [];
    let inUl = false;
    let inOl = false;
    let tableRows = [];

    function flushLists() {
      if (inUl) {
        html.push('</ul>');
        inUl = false;
      }
      if (inOl) {
        html.push('</ol>');
        inOl = false;
      }
    }

    function flushTable() {
      if (!tableRows.length) return;
      if (tableRows.length >= 2 && /^\|?[\s:-]+\|/.test(tableRows[1])) {
        const parseRow = (r) =>
          r
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => c.trim());
        const headers = parseRow(tableRows[0]);
        const bodyRows = tableRows.slice(2).map(parseRow);
        let t = '<table><thead><tr>';
        headers.forEach((h) => {
          t += `<th>${renderInlineMd(h)}</th>`;
        });
        t += '</tr></thead><tbody>';
        bodyRows.forEach((r) => {
          t += '<tr>';
          headers.forEach((_, idx) => {
            t += `<td>${renderInlineMd(r[idx] || '')}</td>`;
          });
          t += '</tr>';
        });
        t += '</tbody></table>';
        html.push(t);
      } else {
        tableRows.forEach((r) => html.push(`<p>${renderInlineMd(r)}</p>`));
      }
      tableRows = [];
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.trim().startsWith('```')) {
        flushLists();
        flushTable();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          html.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
          inCode = false;
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        flushLists();
        flushTable();
        continue;
      }

      // 表格行检测
      if (trimmed.includes('|') && (trimmed.startsWith('|') || tableRows.length > 0)) {
        flushLists();
        tableRows.push(trimmed);
        continue;
      } else {
        flushTable();
      }

      // 标题
      const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        flushLists();
        const lvl = hMatch[1].length;
        html.push(`<h${lvl}>${renderInlineMd(hMatch[2])}</h${lvl}>`);
        continue;
      }

      // 分割线
      if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
        flushLists();
        html.push('<hr />');
        continue;
      }

      // 引用块
      if (trimmed.startsWith('>')) {
        flushLists();
        html.push(`<blockquote>${renderInlineMd(trimmed.replace(/^>\s?/, ''))}</blockquote>`);
        continue;
      }

      // 无序列表
      const ulMatch = trimmed.match(/^[-*+]\s+(.+)$/);
      if (ulMatch) {
        if (inOl) {
          html.push('</ol>');
          inOl = false;
        }
        if (!inUl) {
          html.push('<ul>');
          inUl = true;
        }
        html.push(`<li>${renderInlineMd(ulMatch[1])}</li>`);
        continue;
      }

      // 有序列表
      const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
      if (olMatch) {
        if (inUl) {
          html.push('</ul>');
          inUl = false;
        }
        if (!inOl) {
          html.push('<ol>');
          inOl = true;
        }
        html.push(`<li>${renderInlineMd(olMatch[1])}</li>`);
        continue;
      }

      flushLists();
      html.push(`<p>${renderInlineMd(trimmed)}</p>`);
    }

    if (inCode) {
      html.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
    }
    flushLists();
    flushTable();
    return html.join('\n');
  }

  // ==================== 视图切换与配置状态 ====================

  function switchView(viewName) {
    $('view-empty').classList.toggle('hidden', viewName !== 'empty');
    $('view-progress').classList.toggle('hidden', viewName !== 'progress');
    $('view-done').classList.toggle('hidden', viewName !== 'done');
  }

  async function refreshConfig() {
    try {
      const resp = await fetch('/api/config');
      const data = await resp.json();
      state.config = data;
      const dot = $('apikey-dot');
      const label = $('apikey-label');
      if (data.configured) {
        dot.className = 'status-dot dot-ok';
        label.textContent = `API Key: ${data.masked_key}`;
      } else {
        dot.className = 'status-dot dot-warn';
        label.textContent = '未配置 API Key';
      }
    } catch (e) {
      console.error('加载配置失败', e);
    }
  }

  async function refreshHistory() {
    try {
      const resp = await fetch('/api/history');
      const data = await resp.json();
      const records = data.records || [];
      const cumCost = Number(data.cumulative_cost_rmb || 0);
      $('history-count-label').textContent = `历史转录 (${records.length})`;
      $('history-summary-text').textContent =
        records.length > 0
          ? `最近本地历史转录（刷新不丢失 · 累计消耗预估 ${formatRmb(cumCost)}）`
          : '最近本地历史转录（刷新页面不丢失，免重复扣费转写）';
      const grid = $('history-grid');
      if (!records.length) {
        grid.innerHTML = '<div class="muted-xs">暂无本地历史转录</div>';
        return;
      }
      grid.innerHTML = records
        .map(
          (r) => `
          <div class="history-item ${r.job_id === state.jobId ? 'active' : ''}" data-job="${escapeHtml(r.job_id)}">
            <div class="history-item-info">
              <div class="history-item-title">${escapeHtml(r.filename)}</div>
              <div class="history-item-meta">
                ${formatMs(r.duration_ms)} · ${r.speaker_count || 1}人 · ${formatRmb(r.total_cost_rmb || 0)} · ${escapeHtml((r.created_at || '').slice(5, 16))}
              </div>
            </div>
            <button type="button" class="history-del-btn" data-del="${escapeHtml(r.job_id)}" data-name="${escapeHtml(r.filename)}" title="删除此历史转录">✕</button>
          </div>
        `
        )
        .join('');

      grid.querySelectorAll('.history-item').forEach((card) => {
        card.addEventListener('click', (ev) => {
          const delId = ev.target.getAttribute('data-del');
          if (delId) {
            ev.stopPropagation();
            openDeleteConfirmModal(delId, ev.target.getAttribute('data-name') || '该记录');
            return;
          }
          loadCachedJob(card.getAttribute('data-job'));
        });
      });
    } catch (e) {
      console.error('加载历史记录失败', e);
    }
  }

  function openDeleteConfirmModal(jobId, filename) {
    state.pendingDeleteJobId = jobId;
    state.pendingDeleteFilename = filename;
    $('delete-confirm-text').innerHTML = `确定要删除历史转录 <strong>${escapeHtml(filename)}</strong> 吗？`;
    $('modal-confirm-delete').classList.remove('hidden');
  }

  function closeDeleteConfirmModal() {
    $('modal-confirm-delete').classList.add('hidden');
    state.pendingDeleteJobId = null;
    state.pendingDeleteFilename = '';
  }

  async function confirmDeleteHistory() {
    const jobId = state.pendingDeleteJobId;
    if (!jobId) {
      closeDeleteConfirmModal();
      return;
    }
    await fetch(`/api/history/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    if (state.jobId === jobId) {
      state.jobId = null;
    }
    closeDeleteConfirmModal();
    showToast('已删除该历史转录');
    refreshHistory();
  }

  async function loadCachedJob(jobId) {
    try {
      const resp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
      if (!resp.ok) {
        showToast('读取历史转录失败');
        return;
      }
      const job = await resp.json();
      if (!job.transcript) {
        showToast('该记录无有效转录结果');
        return;
      }
      clearInterval(state.pollTimer);
      state.jobId = job.job_id;
      state.filename = job.filename;
      state.filesize = job.filesize || 0;
      state.transcript = job.transcript;
      state.summaryMarkdown = job.summary || '';
      state.billing = job.billing || {};
      state.activeSentenceId = null;

      // 如果当前选中的本地文件刚好同名，则保留播放器挂载；否则提示可手动关联原音频
      if (!state.selectedFile || state.selectedFile.name !== job.filename) {
        audio.pause();
        state.hasAudioMounted = false;
      }

      if (job.summary_meta) {
        if (job.summary_meta.model) $('sum-model').value = job.summary_meta.model;
        if (job.summary_meta.template) setTemplateTab(job.summary_meta.template);
        $('sum-custom-prompt').value = job.summary_meta.custom_prompt || '';
      }

      $('history-drawer').classList.add('hidden');
      enterDoneView(false);
      refreshHistory();
      showToast(`已加载历史转录：${job.filename}`);
    } catch (e) {
      showToast('加载历史转录异常');
    }
  }

  // ==================== 本地音频挂载与播放器联动 ====================

  function mountAudioFile(file, resetSelection) {
    if (!file) return;
    if (state.objectUrl) {
      URL.revokeObjectURL(state.objectUrl);
    }
    state.selectedFile = file;
    state.objectUrl = URL.createObjectURL(file);
    audio.src = state.objectUrl;
    audio.load();
    state.hasAudioMounted = true;

    if (resetSelection) {
      state.filename = file.name;
      state.filesize = file.size;
      $('selected-file-pill').classList.remove('hidden');
      $('selected-file-info').textContent = `${file.name} (${formatBytes(file.size)})`;
      $('preview-player-card').classList.remove('hidden');
      $('preview-filename').textContent = file.name;
      $('btn-start-transcribe').disabled = false;
    } else {
      $('btn-relink-audio').classList.add('hidden');
      showToast(`已关联本地音频：${file.name}`);
    }
  }

  function updatePlayButtons() {
    const icon = audio.paused ? '▶' : '❚❚';
    $('preview-play-btn').textContent = icon;
    $('prog-play-btn').textContent = icon;
    $('main-play-btn').textContent = icon;
  }

  function toggleAudioPlay() {
    if (!state.hasAudioMounted) {
      $('relink-file-input').click();
      return;
    }
    if (audio.paused) {
      audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  }

  audio.addEventListener('play', updatePlayButtons);
  audio.addEventListener('pause', updatePlayButtons);
  audio.addEventListener('ended', updatePlayButtons);

  audio.addEventListener('loadedmetadata', () => {
    const dur = formatTimeSec(audio.duration);
    $('preview-time').textContent = `00:00 / ${dur}`;
    $('main-dur-time').textContent = dur;
    if (state.selectedFile && !$('view-empty').classList.contains('hidden')) {
      $('selected-file-info').textContent = `${state.selectedFile.name} (${formatBytes(state.selectedFile.size)} · ${dur})`;
    }
  });

  audio.addEventListener('timeupdate', () => {
    const cur = audio.currentTime || 0;
    const dur = audio.duration || (state.transcript ? state.transcript.duration_ms / 1000 : 0) || 0;
    $('preview-time').textContent = `${formatTimeSec(cur)} / ${formatTimeSec(dur)}`;
    $('main-cur-time').textContent = formatTimeSec(cur);
    if (dur > 0) {
      $('main-seek-slider').value = Math.round((cur / dur) * 1000);
    }

    // 随音自动高亮逐字稿
    if (state.transcript && !$('view-done').classList.contains('hidden')) {
      const curMs = cur * 1000;
      const sentences = state.transcript.sentences || [];
      let hit = null;
      for (let i = 0; i < sentences.length; i++) {
        const s = sentences[i];
        if (curMs >= s.begin_time && curMs <= s.end_time + 300) {
          hit = s.id;
          break;
        }
      }
      if (hit && hit !== state.activeSentenceId) {
        state.activeSentenceId = hit;
        highlightActiveCard(true);
      }
    }
  });

  $('main-seek-slider').addEventListener('input', (e) => {
    if (!state.hasAudioMounted || !isFinite(audio.duration) || audio.duration <= 0) return;
    const ratio = Number(e.target.value) / 1000;
    audio.currentTime = ratio * audio.duration;
  });

  $('main-speed').addEventListener('change', (e) => {
    audio.playbackRate = Number(e.target.value) || 1.0;
  });

  function jumpToSecond(sec) {
    // 同步定位左侧最接近该时间点的逐字稿卡片
    if (state.transcript && state.transcript.sentences.length) {
      const targetMs = sec * 1000;
      let best = state.transcript.sentences[0];
      let minDiff = Infinity;
      state.transcript.sentences.forEach((s) => {
        const diff = Math.abs(s.begin_time - targetMs);
        if (diff < minDiff) {
          minDiff = diff;
          best = s;
        }
      });
      state.activeSentenceId = best.id;
      highlightActiveCard(true);
    }

    if (!state.hasAudioMounted) {
      showToast('请点击播放器上方「关联本地音频」以播放原声');
      return;
    }
    audio.currentTime = Math.max(0, sec);
    audio.play().catch(() => {});
  }

  // ==================== 提交转写与轮询状态机 ====================

  async function startTranscription() {
    if (!state.selectedFile) {
      showToast('请先选择本地音频文件');
      return;
    }
    if (!state.config.configured) {
      openApiKeyModal();
      showToast('请先配置阿里云百炼 API Key');
      return;
    }

    const lang = $('param-lang').value;
    const diarVal = $('param-diarization').value;
    const diarization = diarVal !== 'off';
    const speakerCount = diarVal !== 'off' && diarVal !== 'auto' ? parseInt(diarVal, 10) : 0;
    state.autoSummaryMode = $('param-autosummary').value;
    if (state.autoSummaryMode !== 'off') {
      setTemplateTab(state.autoSummaryMode);
    }

    // 切换到进度视图
    switchView('progress');
    $('prog-filename').textContent = state.selectedFile.name;
    $('prog-filemeta').textContent = ` (${formatBytes(state.selectedFile.size)})`;
    $('prog-error-box').classList.add('hidden');
    updateStepperUI({
      status: 'UPLOADING',
      step: 1,
      step_text: '正在将音频发送至本地代理...',
      upload_progress: 0,
      elapsed_sec: 0,
    });

    const qs = new URLSearchParams({
      filename: state.selectedFile.name,
      diarization: String(diarization),
      speaker_count: String(speakerCount),
      language_hints: lang,
    });

    try {
      const resp = await fetch(`/api/jobs?${qs.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: state.selectedFile,
      });
      const data = await resp.json();
      if (!resp.ok || !data.job_id) {
        throw new Error(data.error || '创建转写任务失败');
      }

      state.jobId = data.job_id;
      beginPollingJob(data.job_id);
    } catch (err) {
      showProgressError(err.message || String(err));
    }
  }

  function setStepRowState(num, rowState, metaText) {
    const row = $(`step-item-${num}`);
    const icon = $(`step-icon-${num}`);
    const meta = $(`step-meta-${num}`);
    row.className = 'step-row' + (rowState ? ` ${rowState}` : '');
    if (rowState === 'done') icon.textContent = '✓';
    else if (rowState === 'active') icon.textContent = '●';
    else icon.textContent = '○';
    if (metaText !== undefined) meta.textContent = metaText;
  }

  function updateStepperUI(job) {
    $('prog-elapsed').textContent = `已耗时 ${formatTimeSec(job.elapsed_sec || 0)}`;
    $('prog-headline').textContent = job.step_text || '正在处理音频...';

    const pct = Number(job.upload_progress || 0);
    if (job.status === 'UPLOADING') {
      $('prog-substatus').textContent = '阶段 1 / 3 · 上传临时存储';
      $('prog-fill').style.width = `${Math.max(5, Math.round(pct * 0.35))}%`;
      setStepRowState(1, 'active', `${pct.toFixed(0)}%`);
      setStepRowState(2, '', '等待中');
      setStepRowState(3, '', '等待中');
    } else if (job.status === 'TRANSCRIBING') {
      $('prog-substatus').textContent = '阶段 2 / 3 · 云端极速转写中';
      $('prog-fill').style.width = job.cloud_status === 'RUNNING' ? '72%' : '48%';
      setStepRowState(1, 'done', `100% (${job.upload_sec || '-'}s)`);
      setStepRowState(2, 'active', `${job.cloud_status || 'RUNNING'} (${Math.round(job.elapsed_sec || 0)}s)`);
      setStepRowState(3, '', '等待中');
    } else if (job.status === 'PARSING') {
      $('prog-substatus').textContent = '阶段 3 / 3 · 解析结构化结果';
      $('prog-fill').style.width = '92%';
      setStepRowState(1, 'done', '已完成');
      setStepRowState(2, 'done', '已完成');
      setStepRowState(3, 'active', '解析中...');
    }
    setStepRowState(4, '', state.autoSummaryMode !== 'off' ? '自动衔接' : '手动触发');
  }

  function showProgressError(msg) {
    $('prog-headline').textContent = '转录任务中断';
    $('prog-substatus').textContent = '出现错误';
    $('prog-error-msg').textContent = msg;
    $('prog-error-box').classList.remove('hidden');
  }

  function beginPollingJob(jobId) {
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(async () => {
      try {
        const resp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
        const job = await resp.json();
        if (!resp.ok) {
          throw new Error(job.error || '查询任务状态失败');
        }
        if (job.status === 'COMPLETED') {
          clearInterval(state.pollTimer);
          state.transcript = job.transcript;
          state.filename = job.filename;
          state.filesize = job.filesize;
          state.summaryMarkdown = job.summary || '';
          state.billing = job.billing || {};
          refreshHistory();
          enterDoneView(state.autoSummaryMode !== 'off');
          return;
        }
        if (job.status === 'FAILED') {
          clearInterval(state.pollTimer);
          showProgressError(job.error || '云端转写失败');
          return;
        }
        updateStepperUI(job);
      } catch (err) {
        clearInterval(state.pollTimer);
        showProgressError(err.message || String(err));
      }
    }, 1200);
  }

  // ==================== 完成态：逐字稿渲染与互动 ====================

  function enterDoneView(triggerAutoSummary) {
    switchView('done');
    const tx = state.transcript || { sentences: [], speakers: {}, duration_ms: 0 };
    const spkCount = Object.keys(tx.speakers || {}).length || 1;
    $('done-filename').textContent = state.filename || '音频记录';
    $('done-stats').textContent = `${state.filesize ? formatBytes(state.filesize) + ' · ' : ''}${spkCount} 位说话人 · 共 ${(tx.sentences || []).length} 句`;
    $('main-dur-time').textContent = formatTimeSec(
      (state.hasAudioMounted && isFinite(audio.duration) && audio.duration > 0)
        ? audio.duration
        : tx.duration_ms / 1000
    );
    $('btn-relink-audio').classList.toggle('hidden', state.hasAudioMounted);

    renderSpeakerChips();
    renderTranscriptList();
    renderSummaryArea();
    renderBillingBanner(false);

    if (triggerAutoSummary) {
      generateSummary();
    }
  }

  function renderSpeakerChips() {
    const tx = state.transcript;
    if (!tx) return;
    const keys = Object.keys(tx.speakers || {});
    $('speaker-chips').innerHTML = keys
      .map(
        (k) => `
        <button type="button" class="spk-chip" data-spk="${escapeHtml(k)}">
          <span class="spk-dot" style="background:${speakerColor(k)}"></span>
          <span>${escapeHtml(tx.speakers[k])}</span>
          <span>✎</span>
        </button>
      `
      )
      .join('');

    $('speaker-chips').querySelectorAll('.spk-chip').forEach((btn) => {
      btn.addEventListener('click', () => openSpeakerModal(btn.getAttribute('data-spk')));
    });
  }

  function getDisplayItems() {
    const tx = state.transcript;
    if (!tx || !tx.sentences) return [];
    const kw = state.searchKeyword.toLowerCase();
    const filtered = tx.sentences.filter((s) => {
      if (!kw) return true;
      return (
        s.text.toLowerCase().includes(kw) ||
        speakerName(s.speaker_id).toLowerCase().includes(kw)
      );
    });

    if (state.viewMode !== 'merged') {
      return filtered.map((s) => ({
        id: s.id,
        ids: [s.id],
        begin_time: s.begin_time,
        end_time: s.end_time,
        speaker_id: s.speaker_id,
        text: s.text,
      }));
    }

    const merged = [];
    filtered.forEach((s) => {
      const prev = merged[merged.length - 1];
      if (prev && prev.speaker_id === s.speaker_id && s.begin_time - prev.end_time < 8000) {
        prev.text += ' ' + s.text;
        prev.end_time = s.end_time;
        prev.ids.push(s.id);
      } else {
        merged.push({
          id: s.id,
          ids: [s.id],
          begin_time: s.begin_time,
          end_time: s.end_time,
          speaker_id: s.speaker_id,
          text: s.text,
        });
      }
    });
    return merged;
  }

  function highlightKeywordHtml(raw) {
    const safe = escapeHtml(raw);
    if (!state.searchKeyword) return safe;
    const kwSafe = escapeHtml(state.searchKeyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return safe.replace(new RegExp(`(${kwSafe})`, 'gi'), '<mark>$1</mark>');
  }

  function renderTranscriptList() {
    const container = $('transcript-scroll');
    const items = getDisplayItems();
    if (!items.length) {
      container.innerHTML = '<div class="empty-summary-placeholder">没有匹配的逐字稿内容</div>';
      return;
    }

    container.innerHTML = items
      .map((item) => {
        const isActive = item.ids.includes(state.activeSentenceId);
        return `
          <div class="tx-card ${isActive ? 'active' : ''}"
               data-ids=",${item.ids.join(',')},"
               data-begin="${item.begin_time}"
               data-first-id="${item.id}">
            <div class="tx-card-head">
              <div class="tx-spk-wrap">
                <span class="spk-dot" style="background:${speakerColor(item.speaker_id)}"></span>
                <span>${escapeHtml(speakerName(item.speaker_id))}</span>
                <span class="tx-playing-tag ${isActive ? '' : 'hidden'}">● 正在播放</span>
              </div>
              <span class="tx-time-badge">${formatMs(item.begin_time)}</span>
            </div>
            <p class="tx-card-text">${highlightKeywordHtml(item.text)}</p>
          </div>
        `;
      })
      .join('');

    container.querySelectorAll('.tx-card').forEach((card) => {
      card.addEventListener('click', () => {
        const beginMs = Number(card.getAttribute('data-begin') || 0);
        state.activeSentenceId = Number(card.getAttribute('data-first-id'));
        highlightActiveCard(false);
        jumpToSecond(beginMs / 1000);
      });
    });
  }

  function highlightActiveCard(autoScroll) {
    const container = $('transcript-scroll');
    const needle = `,${state.activeSentenceId},`;
    let activeEl = null;
    container.querySelectorAll('.tx-card').forEach((card) => {
      const ids = card.getAttribute('data-ids') || '';
      const hit = ids.includes(needle);
      card.classList.toggle('active', hit);
      const tag = card.querySelector('.tx-playing-tag');
      if (tag) tag.classList.toggle('hidden', !hit);
      if (hit) activeEl = card;
    });

    if (autoScroll && activeEl && $('chk-autoscroll').checked) {
      activeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function buildFormattedTranscriptText() {
    const tx = state.transcript;
    if (!tx || !tx.sentences || !tx.sentences.length) return tx ? tx.full_text : '';
    return tx.sentences
      .map((s) => `[${formatMs(s.begin_time)}] ${speakerName(s.speaker_id)}：${s.text}`)
      .join('\n');
  }

  function buildSrtContent() {
    const tx = state.transcript;
    if (!tx || !tx.sentences) return '';
    return tx.sentences
      .map(
        (s, idx) =>
          `${idx + 1}\n${formatSrtTime(s.begin_time)} --> ${formatSrtTime(s.end_time)}\n${speakerName(s.speaker_id)}: ${s.text}\n`
      )
      .join('\n');
  }

  // ==================== 通义千问 SSE 流式总结 ====================

  function setTemplateTab(tplKey) {
    state.selectedTemplate = tplKey;
    document.querySelectorAll('.tpl-chip').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-tpl') === tplKey);
    });
  }

  function renderSummaryArea() {
    const box = $('summary-content');
    if (!state.summaryMarkdown) {
      box.innerHTML =
        '<div class="empty-summary-placeholder">点击上方「生成总结」，通义千问将基于左侧逐字稿与说话人名称实时输出结构化纪要。</div>';
      return;
    }
    box.innerHTML = renderMarkdown(state.summaryMarkdown);
    box.querySelectorAll('.ts-jump-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sec = Number(btn.getAttribute('data-sec') || 0);
        jumpToSecond(sec);
      });
    });
  }

  async function generateSummary() {
    if (!state.config.configured) {
      openApiKeyModal();
      showToast('请先配置阿里云百炼 API Key');
      return;
    }
    const txText = buildFormattedTranscriptText();
    if (!txText) {
      showToast('逐字稿为空，无法生成总结');
      return;
    }

    if (state.summaryAbortCtrl) {
      state.summaryAbortCtrl.abort();
    }
    const ctrl = new AbortController();
    state.summaryAbortCtrl = ctrl;

    state.summaryMarkdown = '';
    $('summary-content').innerHTML = '<div class="muted-xs">正在连接通义千问流式生成总结...</div>';
    $('summary-status-badge').textContent = '流式生成中...';
    $('btn-generate-sum').classList.add('hidden');
    $('btn-stop-sum').classList.remove('hidden');
    renderBillingBanner(true);

    try {
      const resp = await fetch('/api/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          job_id: state.jobId || '',
          model: $('sum-model').value,
          template: state.selectedTemplate,
          custom_prompt: $('sum-custom-prompt').value.trim(),
          transcript_text: txText,
        }),
      });

      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.error || `请求失败 (${resp.status})`);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';

        for (const evBlock of events) {
          const line = evBlock.trim();
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr) continue;
          let pkt;
          try {
            pkt = JSON.parse(jsonStr);
          } catch (_) {
            continue;
          }
          if (pkt.type === 'delta' && pkt.content) {
            state.summaryMarkdown += pkt.content;
            renderSummaryArea();
          } else if (pkt.type === 'error') {
            throw new Error(pkt.message || '总结生成异常');
          } else if (pkt.type === 'done') {
            if (pkt.billing) {
              state.billing = pkt.billing;
            }
            $('summary-status-badge').textContent = '生成完成';
          }
        }
      }
      if ($('summary-status-badge').textContent === '流式生成中...') {
        $('summary-status-badge').textContent = '生成完成';
      }
      $('btn-generate-sum').textContent = '重新总结';
      refreshHistory();
    } catch (err) {
      if (err.name === 'AbortError') {
        $('summary-status-badge').textContent = '已手动停止';
      } else {
        $('summary-status-badge').textContent = '生成失败';
        showToast(err.message || '生成总结失败');
        if (!state.summaryMarkdown) {
          $('summary-content').innerHTML = `<div class="error-banner">${escapeHtml(err.message || String(err))}</div>`;
        }
      }
    } finally {
      $('btn-generate-sum').classList.remove('hidden');
      $('btn-stop-sum').classList.add('hidden');
      state.summaryAbortCtrl = null;
      renderBillingBanner(false);
    }
  }

  // ==================== 导出与下载工具 ====================

  function baseStem() {
    const name = state.filename || 'audio';
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(0, dot) : name;
  }

  function downloadBlob(filename, content, mime) {
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copyText(text, label) {
    if (!text) {
      showToast('当前没有可复制的内容');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制${label}`);
    } catch (_) {
      showToast('复制失败，请手动选中复制');
    }
  }

  // ==================== 弹窗事件（API Key & 说话人重命名） ====================

  function openApiKeyModal() {
    $('input-apikey').value = '';
    $('input-baseurl').value = state.config.base_url || 'https://dashscope.aliyuncs.com';
    $('apikey-current-hint').textContent = state.config.configured
      ? `当前已保存：${state.config.masked_key}（留空并点保存可清空，不改密钥请点取消）`
      : '尚未配置密钥，粘贴百炼 sk- 开头的 API Key 即可';
    $('modal-apikey').classList.remove('hidden');
    setTimeout(() => $('input-apikey').focus(), 50);
  }

  function closeApiKeyModal() {
    $('modal-apikey').classList.add('hidden');
  }

  async function saveApiKey() {
    const val = $('input-apikey').value.trim();
    const baseUrl = $('input-baseurl').value;
    if (!val && state.config.configured) {
      // 仅更新地域节点，不清空已有 Key
      const resp = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base_url: baseUrl }),
      });
      if (resp.ok) {
        await refreshConfig();
        closeApiKeyModal();
        showToast('已更新地域节点配置');
      }
      return;
    }

    const resp = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: val, base_url: baseUrl }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      showToast(data.error || '保存失败');
      return;
    }
    await refreshConfig();
    closeApiKeyModal();
    showToast(data.configured ? 'API Key 已保存至本地 .env' : 'API Key 已清空');
  }

  function openSpeakerModal(spkKey) {
    state.editingSpeakerId = spkKey;
    const current = speakerName(spkKey);
    $('speaker-modal-hint').textContent = `将「${current}」全局重命名为：`;
    $('input-speaker-name').value = current;
    $('modal-speaker').classList.remove('hidden');
    setTimeout(() => {
      $('input-speaker-name').focus();
      $('input-speaker-name').select();
    }, 50);
  }

  function closeSpeakerModal() {
    $('modal-speaker').classList.add('hidden');
    state.editingSpeakerId = null;
  }

  async function saveSpeakerName() {
    const spkKey = state.editingSpeakerId;
    const newName = $('input-speaker-name').value.trim();
    if (spkKey === null || !newName || !state.transcript) {
      closeSpeakerModal();
      return;
    }
    state.transcript.speakers[spkKey] = newName;
    renderSpeakerChips();
    renderTranscriptList();
    closeSpeakerModal();

    if (state.jobId) {
      await fetch(`/api/jobs/${encodeURIComponent(state.jobId)}/speakers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ speakers: { [spkKey]: newName } }),
      }).catch(() => {});
    }
    showToast(`已重命名为「${newName}」，可点击「重新总结」同步至纪要`);
  }

  // ==================== 事件绑定初始化 ====================

  function bindEvents() {
    // 顶部导航
    $('btn-apikey').addEventListener('click', openApiKeyModal);
    $('btn-close-apikey').addEventListener('click', closeApiKeyModal);
    $('btn-cancel-apikey').addEventListener('click', closeApiKeyModal);
    $('btn-save-apikey').addEventListener('click', saveApiKey);
    $('input-apikey').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveApiKey();
    });

    $('btn-history').addEventListener('click', () => {
      $('history-drawer').classList.toggle('hidden');
      if (!$('history-drawer').classList.contains('hidden')) refreshHistory();
    });
    $('btn-close-history').addEventListener('click', () => {
      $('history-drawer').classList.add('hidden');
    });

    $('btn-new-audio').addEventListener('click', () => {
      clearInterval(state.pollTimer);
      if (state.summaryAbortCtrl) state.summaryAbortCtrl.abort();
      switchView('empty');
    });

    // 文件选择与拖拽
    const dropzone = $('dropzone');
    dropzone.addEventListener('click', () => $('file-input').click());
    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') $('file-input').click();
    });
    $('file-input').addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) {
        mountAudioFile(e.target.files[0], true);
      }
    });

    $('btn-relink-audio').addEventListener('click', () => $('relink-file-input').click());
    $('relink-file-input').addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) {
        mountAudioFile(e.target.files[0], false);
      }
    });

    ['dragenter', 'dragover'].forEach((evt) => {
      dropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      dropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
      });
    });
    dropzone.addEventListener('drop', (e) => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files[0]) {
        mountAudioFile(files[0], true);
      }
    });

    // 播放按钮
    $('preview-play-btn').addEventListener('click', toggleAudioPlay);
    $('prog-play-btn').addEventListener('click', toggleAudioPlay);
    $('main-play-btn').addEventListener('click', toggleAudioPlay);

    // 启动转录 & 错误返回
    $('btn-start-transcribe').addEventListener('click', startTranscription);
    $('btn-retry-back').addEventListener('click', () => switchView('empty'));

    // 逐字稿工具条
    $('btn-mode-sentence').addEventListener('click', () => {
      state.viewMode = 'sentence';
      $('btn-mode-sentence').classList.add('active');
      $('btn-mode-merged').classList.remove('active');
      renderTranscriptList();
    });
    $('btn-mode-merged').addEventListener('click', () => {
      state.viewMode = 'merged';
      $('btn-mode-merged').classList.add('active');
      $('btn-mode-sentence').classList.remove('active');
      renderTranscriptList();
    });

    $('tx-search').addEventListener('input', (e) => {
      state.searchKeyword = e.target.value.trim();
      renderTranscriptList();
    });

    $('btn-copy-tx').addEventListener('click', () => {
      copyText(buildFormattedTranscriptText(), '完整逐字稿');
    });
    $('btn-export-txt').addEventListener('click', () => {
      const txt = buildFormattedTranscriptText();
      if (!txt) return showToast('暂无可导出的逐字稿');
      downloadBlob(`${baseStem()}_逐字稿.txt`, txt, 'text/plain;charset=utf-8');
    });
    $('btn-export-srt').addEventListener('click', () => {
      const srt = buildSrtContent();
      if (!srt) return showToast('暂无可导出的字幕');
      downloadBlob(`${baseStem()}_字幕.srt`, srt, 'text/plain;charset=utf-8');
    });

    // 说话人改名弹窗
    $('btn-close-speaker').addEventListener('click', closeSpeakerModal);
    $('btn-cancel-speaker').addEventListener('click', closeSpeakerModal);
    $('btn-save-speaker').addEventListener('click', saveSpeakerName);
    $('input-speaker-name').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveSpeakerName();
    });

    // 删除历史记录二次确认弹窗
    $('btn-close-delete').addEventListener('click', closeDeleteConfirmModal);
    $('btn-cancel-delete').addEventListener('click', closeDeleteConfirmModal);
    $('btn-confirm-delete').addEventListener('click', confirmDeleteHistory);

    // 总结控制
    $('sum-model').addEventListener('change', () => {
      if (!state.billing || !state.billing.llm) {
        renderBillingBanner(false);
      }
    });
    document.querySelectorAll('.tpl-chip').forEach((btn) => {
      btn.addEventListener('click', () => setTemplateTab(btn.getAttribute('data-tpl')));
    });
    $('btn-generate-sum').addEventListener('click', generateSummary);
    $('btn-stop-sum').addEventListener('click', () => {
      if (state.summaryAbortCtrl) state.summaryAbortCtrl.abort();
    });
    $('sum-custom-prompt').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') generateSummary();
    });

    // 总结导出
    $('btn-copy-md').addEventListener('click', () => {
      copyText(state.summaryMarkdown, '总结 Markdown');
    });
    $('btn-dl-sum').addEventListener('click', () => {
      if (!state.summaryMarkdown) return showToast('请先生成 AI 总结');
      downloadBlob(`${baseStem()}_AI总结.md`, `# ${state.filename} · AI 总结\n\n${state.summaryMarkdown}\n`, 'text/markdown;charset=utf-8');
    });
    $('btn-dl-bundle').addEventListener('click', () => {
      const txText = buildFormattedTranscriptText();
      if (!txText && !state.summaryMarkdown) return showToast('暂无可导出内容');
      const bundle = [
        `# ${state.filename || '音频'} · AI 总结与完整逐字稿`,
        '',
        '## 一、 通义千问 AI 结构化总结',
        '',
        state.summaryMarkdown || '*(尚未生成总结)*',
        '',
        '---',
        '',
        '## 二、 完整带时间戳逐字稿',
        '',
        txText,
        '',
      ].join('\n');
      downloadBlob(`${baseStem()}_总结与逐字稿合集.md`, bundle, 'text/markdown;charset=utf-8');
    });
  }

  // 启动初始化
  bindEvents();
  refreshConfig();
  refreshHistory();
})();
