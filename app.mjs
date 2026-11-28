import { createViewer } from './viewer.mjs';

const byId = id => document.getElementById(id);
const number = (value, digits = 1) => new Intl.NumberFormat('zh-CN', { maximumFractionDigits: digits }).format(value);
const money = value => number(value, 2);
const colors = [
  { name: '雾蓝', value: '#8fa8f5' }, { name: '象牙白', value: '#e5dcc7' },
  { name: '石墨黑', value: '#555c6b' }, { name: '陶土橙', value: '#dc8b6d' },
  { name: '鼠尾草绿', value: '#87ae99' }, { name: '烟紫', value: '#b49ad2' },
];
const referenceSize = [260, 260, 300];
const minimumWall = 4;
const layerHeight = 0.20;
const maxFiles = 25;
const singleUploadSize = 16 * 1024 * 1024;
const minimumScale = 0.0001;
const maximumScale = 1000;
const lengthUnits = { mm: 1, cm: 10, m: 1000, in: 25.4 };
const validPages = ['workspace', 'orders'];
const icons = {
  brand: '<path d="m12 2 9 5v10l-9 5-9-5V7l9-5Z"/><path d="m3 7 9 5 9-5m-9 5v10M7.5 4.5l9 5v5"/>',
  cube: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
  order: '<path d="M8 4H6a2 2 0 0 0-2 2v13a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V6a2 2 0 0 0-2-2h-2"/><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M8 11h8m-8 4h6"/>',
  sliders: '<path d="M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.2 9a2.9 2.9 0 0 1 5.6 1c0 1.7-2.8 2-2.8 3.8m0 3h.01"/>',
  upload: '<path d="M12 16V4m-4 4 4-4 4 4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
  download: '<path d="M12 4v12m-4-4 4 4 4-4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm9 9-9 5-9-5m18 4-9 5-9-5"/>',
  ruler: '<path d="M3 8h18v8H3zM7 8v4m5-4v3m5-3v4"/>',
  target: '<circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="1.5"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',
  focus: '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/><circle cx="12" cy="12" r="3"/>',
  supports: '<path d="M4 20h16M7 20v-8m5 8V7m5 13v-6M4 9l7-5 9 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  box: '<path d="M4 8h16v12H4zM3 4h18v4H3zM10 12h4"/>',
  file: '<path d="M6 3h8l4 4v14H6zM13 3v5h5M9 13h6m-6 4h4"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  warning: '<path d="M10.3 4.7a2 2 0 0 1 3.4 0l7.2 12.6a2 2 0 0 1-1.7 3H4.8a2 2 0 0 1-1.7-3l7.2-12.6ZM12 9v4m0 3h.01"/>',
};

function icon(name) {
  return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
}

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value != null) node.textContent = value;
  return node;
}

function hydrateIcons(root = document) {
  for (const node of root.querySelectorAll('[data-icon]')) node.innerHTML = icon(node.dataset.icon);
}

const state = {
  parts: [], activeId: null, view: 'model', color: colors[0],
  quantity: 1, infill: 25, quote: null, layer: .72, busy: false, submitting: false,
  splitSize: [...referenceSize],
};
const connected = document.querySelector('meta[name="print-service"]')?.content === 'same-origin';
let viewer;
let previousView = 'model';
let toastTimeout;
let quoteTimeout;
let quoteController;
let quoteRevision = 0;
let orderRefresh = 0;
let submissionAttempt;
let dragDepth = 0;

async function api(path, { method = 'GET', data, body, signal } = {}) {
  const options = { method, body, signal, cache: 'no-store' };
  if (data !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(data);
  }
  const response = await fetch(path, options);
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload === null) {
    const error = new Error(payload?.error || '暂时无法连接服务，请稍后重试。');
    error.status = response.status;
    throw error;
  }
  return payload;
}

async function uploadModel(path, file, reportProgress) {
  if (file.size <= singleUploadSize) {
    reportProgress(0);
    await api(path, { method: 'PUT', body: file });
    reportProgress(file.size);
    return;
  }

  const uploadPath = `${path}/multipart`;
  const session = await api(uploadPath, { method: 'POST' });
  if (session.completed) {
    reportProgress(file.size);
    return;
  }
  const { partSize, uploadedParts } = session;
  if (!Number.isSafeInteger(partSize) || partSize <= 0 || !Array.isArray(uploadedParts)) {
    throw new Error('无法读取大文件上传进度，请继续提交。');
  }
  const partCount = Math.ceil(file.size / partSize);
  const done = new Set(uploadedParts);
  let sent = 0;
  for (const partNumber of done) {
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > partCount) {
      throw new Error('大文件上传进度异常，请继续提交。');
    }
    sent += Math.min(partSize, file.size - (partNumber - 1) * partSize);
  }
  reportProgress(sent);
  for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
    if (done.has(partNumber)) continue;
    const start = (partNumber - 1) * partSize;
    const chunk = file.slice(start, start + partSize);
    await api(`${uploadPath}/${partNumber}`, { method: 'PUT', body: chunk });
    sent += chunk.size;
    reportProgress(sent);
  }
  await api(`${uploadPath}/complete`, { method: 'POST' });
}

async function loadPublicConfig() {
  if (!connected) return;
  try {
    const config = await api('/api/config');
    if (config.splitSize?.length === 3 && config.splitSize.every(value => Number.isFinite(value) && value > 0)) {
      state.splitSize = config.splitSize;
      renderChecks();
    }
    for (const option of byId('infill').options) {
      const price = config.infillPrices?.[option.value];
      option.textContent = Number.isFinite(price) ? `${option.value}% · 加 ¥${money(price)}` : `${option.value}%`;
    }
  } catch {
    // Core preview controls stay available during a temporary service outage.
  }
}

function toast(message) {
  const node = byId('toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => { node.hidden = true; }, 4600);
}

function fileMessage(message = '') {
  const node = byId('file-message');
  node.textContent = message;
  node.hidden = !message;
}

function getActive() {
  return state.parts.find(part => part.id === state.activeId);
}

function previewable(part) {
  return Boolean(part && !part.previewUnavailable);
}

function uniqueId() {
  return crypto.randomUUID();
}

function centimeters(millimeters) {
  return number(millimeters / lengthUnits.cm, 2);
}

function sizeText(dimensions) {
  return `${dimensions.map(centimeters).join(' × ')} cm`;
}

function inputNumber(value) {
  return String(Number(value.toPrecision(12)));
}

function validScale(factor) {
  return Number.isFinite(factor) && factor >= minimumScale && factor <= maximumScale;
}

function scaledPart(part) {
  return {
    ...part,
    dimensions: part.dimensions.map(value => value * part.scale),
    volumeMm3: part.volumeMm3 * part.scale ** 3,
    surfaceMm2: part.surfaceMm2 * part.scale ** 2,
  };
}

function hoursText(hours) {
  const minutes = Math.max(1, Math.round(hours * 60));
  if (minutes < 60) return `${number(minutes, 0)} 分钟`;
  return `${number(Math.floor(minutes / 60), 0)} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ''}`;
}

function syncViewer({ restoreView = false } = {}) {
  const part = getActive();
  const hasPreview = previewable(part);
  byId('empty-viewer').hidden = Boolean(part);
  byId('unavailable-viewer').hidden = !part?.previewUnavailable;
  byId('viewer').setAttribute('aria-hidden', String(!hasPreview));
  for (const tab of document.querySelectorAll('[data-view]')) tab.disabled = !hasPreview;
  byId('reset-view').disabled = !hasPreview || !viewer;
  byId('save-image').disabled = !hasPreview || !viewer;
  byId('focus-surface').disabled = !hasPreview || !viewer;
  byId('generate-supports').disabled = !hasPreview || !viewer;
  byId('support-style').disabled = !hasPreview || !viewer;
  syncScaleControls();
  if (!hasPreview || !viewer) return;

  viewer.setScale(part.scale);
  viewer.setColor(state.color.value);
  viewer.setLayerHeight(layerHeight);
  viewer.setLayer(state.layer);
  if (restoreView) viewer.setView(state.view);
}

function renderReadout() {
  const part = getActive();
  const hasPreview = previewable(part);
  const dimensions = hasPreview ? scaledPart(part).dimensions : null;
  for (const [index, axis] of ['x','y','z'].entries()) byId(`dim-${axis}`).textContent = dimensions ? centimeters(dimensions[index]) : '—';
  if (document.activeElement !== byId('scale')) byId('scale').value = hasPreview ? inputNumber(part.scale * 100) : '';
  byId('layer-value').textContent = dimensions ? `${centimeters(dimensions[2] * state.layer)} cm` : '—';
  byId('layer-controls').hidden = !hasPreview || state.view !== 'layers';
}

function renderFiles() {
  const list = byId('file-list');
  list.replaceChildren();
  byId('file-count').textContent = state.parts.length;
  if (!state.parts.length) list.append(element('p', 'files-empty', '拖入或选择 STL、3MF 文件。'));
  for (const part of state.parts) {
    const row = element('div', `file-row${part.id === state.activeId ? ' selected' : ''}`);
    const select = element('button', 'file-select');
    select.type = 'button';
    select.title = part.name;
    select.setAttribute('aria-pressed', part.id === state.activeId);
    const fileIcon = element('span');
    fileIcon.innerHTML = icon('file');
    const tag = element('i', '', part.demo ? '示例' : (part.unitKnown ? '3MF' : 'STL'));
    const label = part.previewUnavailable ? '待人工预览' : sizeText(scaledPart(part).dimensions);
    select.append(fileIcon, element('strong', '', part.name), element('small', '', label), tag);
    select.addEventListener('click', () => selectPart(part));
    const remove = element('button', 'icon-button');
    remove.type = 'button';
    remove.title = '移除文件';
    remove.setAttribute('aria-label', `移除 ${part.name}`);
    remove.innerHTML = icon('close');
    remove.addEventListener('click', () => removePart(part));
    row.append(select, remove);
    list.append(row);
  }
}

function quotePayload() {
  return {
    parts: state.parts.map(({ name, dimensions, volumeMm3, surfaceMm2, triangles, scale, file, diagnostics, previewUnavailable }) => ({
      name, dimensions, volumeMm3, surfaceMm2, triangles, scale, size: file?.size ?? 0, diagnostics, previewUnavailable,
    })),
    material: 'PLA', quality: 'standard', color: state.color.name, quantity: state.quantity, infill: state.infill,
  };
}

function canSubmit() {
  return !state.busy && !state.submitting && state.quote && state.parts.length && state.parts.every(part => part.file);
}

function paintQuote(quote, note, retry = false) {
  state.quote = quote;
  byId('quote-price').textContent = Number.isFinite(quote?.price) ? money(quote.price) : '—';
  byId('quote-grams').textContent = Number.isFinite(quote?.grams) ? `${number(quote.grams)} g` : '—';
  byId('quote-hours').textContent = Number.isFinite(quote?.hours) ? hoursText(quote.hours) : '—';
  byId('quote-type-label').textContent = quote?.requiresReview ? '待人工报价' : '模型估算';
  byId('quote-note').textContent = note;
  byId('retry-quote').hidden = !retry;
  byId('submit-button').disabled = !canSubmit();
}

function renderQuote() {
  const revision = ++quoteRevision;
  quoteController?.abort();
  clearTimeout(quoteTimeout);
  if (!state.parts.length) {
    paintQuote(null, '上传模型后自动试算。');
    return;
  }
  if (!connected) {
    paintQuote(null, '接入打印服务后可获取估价并提交申请。');
    return;
  }
  paintQuote(null, '正在计算估价…');
  const data = quotePayload();
  const demo = state.parts.some(part => part.demo);
  quoteTimeout = setTimeout(async () => {
    const controller = new AbortController();
    quoteController = controller;
    try {
      const quote = await api('/api/quote', { method: 'POST', data, signal: controller.signal });
      if (revision !== quoteRevision) return;
      if (quote.requiresReview && quote.price == null) {
        paintQuote(quote, '暂时无法按模型估价。你可以提交申请，等待人工报价。');
        return;
      }
      if (!Number.isFinite(quote.price)) throw new Error('暂时无法估价，请稍后重试。');
      const minimum = quote.minimumApplied ? `整单起印价 ¥${money(quote.minimumPrice)}。` : '';
      const infillFee = Number.isFinite(quote.infillFee) ? `含填充费 ¥${money(quote.infillFee)}。` : '';
      const guidance = demo ? '上传你的模型后即可提交申请。' : '正式费用以确认报价为准。';
      paintQuote(quote, minimum + infillFee + guidance);
    } catch (error) {
      if (revision === quoteRevision && error.name !== 'AbortError') paintQuote(null, error.message, true);
    } finally {
      if (quoteController === controller) quoteController = null;
    }
  }, 160);
}

function setView(view) {
  state.view = view;
  for (const button of document.querySelectorAll('[data-view]')) {
    const active = button.dataset.view === (view === 'photo' ? 'model' : view);
    button.classList.toggle('selected', active);
    button.setAttribute('aria-pressed', active);
  }
  viewer?.setView(view);
  const labels = {
    model: ['平台 26 × 26 cm','每格 1 cm <b>·</b> 左键旋转 <b>·</b> 中键平移 <b>·</b> 滚轮缩放'],
    layers: ['平台 26 × 26 cm','每格 1 cm <b>·</b> 拖动旋转 <b>·</b> 调整截层高度'],
    size: ['平台 26 × 26 cm','平台外参照物按实物大小显示 <b>·</b> 拖动旋转'],
    photo: ['PLA · 层高 0.20 mm','拖动旋转 <b>·</b> 滚动放大看层纹'],
  };
  byId('stage-label').textContent = labels[view][0];
  byId('stage-caption').innerHTML = labels[view][1];
  byId('viewer').setAttribute('aria-label', view === 'size' ? '打印模型与平台外参照物的同尺度三维预览' : '拖动旋转，滚动缩放的三维模型');
  byId('drop-zone').classList.toggle('photo-stage', view === 'photo');
  byId('focus-surface').setAttribute('aria-pressed', String(view === 'photo'));
  byId('focus-label').textContent = view === 'photo' ? '返回 3D 视图' : '成品特写';
  byId('generate-supports').hidden = view !== 'model';
  byId('support-style').hidden = view !== 'model';
  renderReadout();
}

function paintSupportStatus({ enabled, count }) {
  byId('generate-supports').setAttribute('aria-pressed', String(enabled && count > 0));
  byId('supports-label').textContent = enabled && count > 0 ? '隐藏支撑' : '生成支撑';
}

function diagnose(part) {
  if (part.previewUnavailable) return [{
    code: 'preview-unavailable', title: '待人工预览', detail: '已保留原文件，提交后由工作人员检查模型并报价。', warning: false,
  }];
  const issues = [];
  const add = (code, title, detail, warning = true) => issues.push({ code, title, detail, warning });
  const diagnostics = part.diagnostics;
  if (diagnostics?.boundaryEdges > 0) add('open', '模型疑似破面', `发现 ${number(diagnostics.boundaryEdges, 0)} 条未闭合边。建议封补孔洞后重新导出。`);
  if (diagnostics?.nonManifoldEdges > 0) add('nonmanifold', '网格连接异常', `发现 ${number(diagnostics.nonManifoldEdges, 0)} 条异常连接边。请检查重叠面或相交的部件。`);
  if (diagnostics?.windingEdges > 0) add('winding', '部分表面朝向不一致', `发现 ${number(diagnostics.windingEdges, 0)} 条相邻面朝向异常的边。可在建模软件中统一法线。`);
  if (diagnostics?.degenerateTriangles > 0) add('degenerate', '发现无面积的面', `发现 ${number(diagnostics.degenerateTriangles, 0)} 个退化三角面。建议清理重复顶点或折叠的面。`);
  if (diagnostics?.components > 1) add('components', '包含多个独立部分', `识别到 ${number(diagnostics.components, 0)} 个独立网格，请核对它们是否为设计中的部件。`, false);
  if (diagnostics?.topologyComplete === false) add('limited', '网格检查范围有限', '模型面数较多，建议在建模或切片软件中再检查封闭性。', false);
  const measuredWall = diagnostics?.wallThicknessMm ?? diagnostics?.minimumWallMm ?? null;
  const sampleWall = measuredWall * part.scale;
  if (Number.isFinite(sampleWall) && sampleWall > 0 && sampleWall < minimumWall) {
    const sample = sampleWall < 0.05 ? '不到 0.01 cm' : sampleWall >= 3.95 ? '略低于 0.4 cm' : `约 ${centimeters(sampleWall)} cm`;
    add('thin', '局部壁厚不足 0.4 cm', `按成品尺寸抽样，局部壁厚${sample}。建议将薄处加厚至 0.4 cm 后再导出。`);
  }
  if (measuredWall == null && diagnostics) add('wall-unmeasured', '壁厚需复核', '未取得可靠的壁厚抽样，请在建模软件中核对最薄处是否达到 0.4 cm。', false);
  const dimensions = scaledPart(part).dimensions;
  if (dimensions.some((value, axis) => value > state.splitSize[axis])) add('split', '建议分件打印', '可以先把模型拆成多个部件，分别上传，打印后再组装。');
  return issues;
}

function renderChecks({ pop = false, previous = new Set() } = {}) {
  const groups = state.parts.map(part => ({ part, issues: diagnose(part) }));
  const warnings = groups.flatMap(({part, issues}) => issues.filter(issue => issue.warning).map(issue => ({ ...issue, key: `${part.id}:${issue.code}`, demo: part.demo })));
  const button = byId('check-button');
  button.disabled = !groups.length;
  button.classList.toggle('warning', Boolean(warnings.length));
  button.firstElementChild.innerHTML = icon(warnings.length ? 'warning' : 'check');
  byId('check-label').textContent = '模型检查';
  byId('check-summary').textContent = warnings.length ? `${warnings.length} 项提醒` : groups.length ? '查看检查结果' : '';
  byId('check-title').textContent = warnings.length ? '请检查模型' : '模型检查结果';
  byId('check-description').textContent = warnings.length ? `${warnings.length} 项需要核对，确认后可以继续提交。` : '检查当前文件的网格和成品尺寸。';
  const results = byId('check-results');
  results.replaceChildren();
  for (const { part, issues } of groups) {
    const group = element('section', 'check-group');
    group.append(element('h3', '', part.name));
    for (const issue of issues) {
      const item = element('div', `check-item${issue.warning ? ' warning' : ''}`);
      item.append(element('strong', '', issue.title), element('p', '', issue.detail));
      group.append(item);
    }
    if (!issues.length) group.append(element('p', 'check-item', '当前检查未发现需要提醒的问题。'));
    results.append(group);
  }
  if (groups.length) results.append(element('p', 'check-limits', '壁厚为几何抽样结果，细小局部以建模软件复核为准。'));
  if (pop && warnings.some(issue => !issue.demo && !previous.has(issue.key)) && !byId('check-dialog').open) byId('check-dialog').showModal();
}

function warningKeys() {
  return new Set(state.parts.flatMap(part => diagnose(part).filter(issue => issue.warning).map(issue => `${part.id}:${issue.code}`)));
}

function renderWorkspace({ restoreView = false } = {}) {
  if (restoreView && state.view === 'photo') setView('model');
  syncViewer({ restoreView });
  renderReadout();
  renderFiles();
  renderQuote();
  renderChecks();
}

function setBusy(busy) {
  state.busy = busy;
  byId('upload-button').disabled = busy;
  byId('add-file').disabled = busy;
  byId('demo-button').disabled = busy;
  syncScaleControls();
  byId('submit-button').disabled = !canSubmit();
}

function syncScaleControls() {
  const part = getActive();
  const disabled = !previewable(part) || state.busy;
  byId('scale').disabled = disabled;
  byId('size-scale-button').disabled = disabled || !part.dimensions.some(value => value > 0);
}

function requireViewer() {
  if (viewer) return true;
  toast('当前浏览器未能启动 3D 预览。请开启硬件加速后重试。');
  return false;
}

async function loadDemo() {
  if (state.busy || !requireViewer()) return;
  if (state.parts.some(part => !part.demo)) {
    toast('当前已加载你的模型，移除文件后可再试用示例。');
    return;
  }
  let info;
  try {
    info = await viewer.loadDemo();
  } catch (error) {
    if (!state.busy && !state.parts.length) fileMessage('示例模型加载失败，请点击「试用示例」重试。');
    return;
  }
  if (!info) return;
  const part = { ...info, id: uniqueId(), file: null, demo: true, scale: 1 };
  state.parts = [part];
  state.activeId = part.id;
  fileMessage();
  renderWorkspace({ restoreView: true });
}

async function loadFiles(fileList, replaceCurrent = false) {
  if (state.busy || !requireViewer()) return;
  const files = [...fileList];
  if (!files.length) return;
  const prior = warningKeys();
  setBusy(true);
  const errors = [];
  let added = 0;
  fileMessage('正在读取模型并检查网格…');
  for (const file of files) {
    if ((!replaceCurrent || added) && state.parts.filter(part => !part.demo).length >= maxFiles) {
      errors.push(`每单最多上传 ${maxFiles} 个模型。`);
      break;
    }
    if (!/\.(stl|3mf)$/i.test(file.name)) {
      errors.push(`${file.name} 格式不支持`);
      continue;
    }
    let info;
    try {
      info = await viewer.loadFile(file);
    } catch (error) {
      if (error.code !== 'PREVIEW_UNAVAILABLE') {
        errors.push(`${file.name}：${error.message || '无法读取模型'}`);
        continue;
      }
      info = {
        name: file.name, previewUnavailable: true, unitKnown: /\.3mf$/i.test(file.name),
        dimensions: [0, 0, 0], volumeMm3: 0, surfaceMm2: 0, triangles: 0,
      };
    }
    const part = { ...info, id: uniqueId(), file, demo: false, scale: 1 };
    if (added === 0) state.parts = replaceCurrent ? [] : state.parts.filter(existing => !existing.demo);
    state.parts.push(part);
    state.activeId = part.id;
    added += 1;
  }
  setBusy(false);
  if (errors.length) fileMessage(errors.join('。'));
  else if (added) fileMessage(state.parts.some(part => !part.unitKnown && !part.demo && previewable(part)) ? 'STL 按毫米读取。请在尺寸对照中核对成品大小。' : '');
  renderWorkspace({ restoreView: true });
  renderChecks({ pop: true, previous: prior });
  if (added && !byId('check-dialog').open) toast(`已添加 ${added} 个模型文件`);
}

async function selectPart(part) {
  if (state.busy || state.activeId === part.id || !requireViewer()) return;
  setBusy(true);
  try {
    if (part.demo) await viewer.loadDemo();
    else if (previewable(part)) await viewer.loadFile(part.file);
    state.activeId = part.id;
    byId('scale').value = previewable(part) ? inputNumber(part.scale * 100) : '';
  } catch (error) {
    toast(error.message || '无法预览该模型。');
  } finally {
    setBusy(false);
    renderWorkspace({ restoreView: true });
  }
}

async function removePart(part) {
  if (state.busy) return;
  state.parts = state.parts.filter(item => item.id !== part.id);
  if (!state.parts.length) fileMessage();
  if (state.activeId === part.id) {
    state.activeId = null;
    if (state.parts.length) await selectPart(state.parts.at(-1));
  }
  renderWorkspace();
}

function settingChanged() {
  syncViewer();
  renderQuote();
}

function applyScale(part, factor) {
  const prior = warningKeys();
  part.scale = factor;
  byId('scale').value = inputNumber(factor * 100);
  settingChanged();
  renderReadout();
  renderFiles();
  renderChecks({ pop: true, previous: prior });
}

function registerSizeScaling() {
  const dialog = byId('scale-dialog');
  const axis = byId('scale-axis');
  const unit = byId('scale-unit');
  const target = byId('scale-target');
  let previousUnit = unit.value;
  let unchangedMillimeters = null;
  let unchangedValue = '';

  function targetMillimeters(unitName = unit.value) {
    if (unchangedMillimeters !== null && target.value === unchangedValue) return unchangedMillimeters;
    return target.valueAsNumber * lengthUnits[unitName];
  }

  function displayTarget(millimeters) {
    const value = millimeters / lengthUnits[unit.value];
    const rounded = unit.value === 'cm' ? Number(value.toFixed(2)) : value;
    target.value = inputNumber(rounded || value);
    unchangedMillimeters = millimeters;
    unchangedValue = target.value;
  }

  function targetFactor(part) {
    return targetMillimeters() / part.dimensions[Number(axis.value)];
  }

  function updateResult(part) {
    const factor = targetFactor(part);
    const currentEdge = part.dimensions[Number(axis.value)];
    const valid = validScale(factor);
    const result = byId('scale-result');
    byId('apply-size-scale').disabled = !valid;
    result.classList.toggle('error', !valid && target.value !== '');
    if (valid) {
      const dimensions = part.dimensions.map(value => value * factor);
      result.textContent = `成品长 × 宽 × 高 ${sizeText(dimensions)} · 缩放 ${number(factor * 100, 4)}%`;
    } else if (!target.value) {
      result.textContent = '请输入目标成品尺寸。';
    } else {
      const unitFactor = lengthUnits[unit.value];
      result.textContent = `目标尺寸需在 ${inputNumber(currentEdge * minimumScale / unitFactor)}–${inputNumber(currentEdge * maximumScale / unitFactor)} ${unit.value} 之间。`;
    }
  }

  function useCurrentEdge(part) {
    const currentEdge = part.dimensions[Number(axis.value)] * part.scale;
    displayTarget(currentEdge);
    updateResult(part);
  }

  byId('size-scale-button').addEventListener('click', () => {
    const part = getActive();
    if (!previewable(part) || state.busy) return;
    for (const option of axis.options) option.disabled = !(part.dimensions[Number(option.value)] > 0);
    if (axis.selectedOptions[0].disabled) axis.value = [...axis.options].find(option => !option.disabled).value;
    previousUnit = unit.value;
    useCurrentEdge(part);
    dialog.showModal();
    target.select();
  });
  axis.addEventListener('change', () => useCurrentEdge(getActive()));
  unit.addEventListener('change', () => {
    const millimeters = targetMillimeters(previousUnit);
    previousUnit = unit.value;
    if (Number.isFinite(millimeters)) displayTarget(millimeters);
    updateResult(getActive());
  });
  target.addEventListener('input', () => {
    unchangedMillimeters = null;
    updateResult(getActive());
  });
  byId('scale-form').addEventListener('submit', event => {
    event.preventDefault();
    const part = getActive();
    const factor = targetFactor(part);
    if (!validScale(factor)) {
      updateResult(part);
      return;
    }
    dialog.close();
    applyScale(part, factor);
  });
}

function renderOptions() {
  byId('infill').value = String(state.infill);
  const swatches = byId('swatches');
  const colorNodes = colors.map((color, index) => {
    const button = element('button', `swatch${index === 0 ? ' selected' : ''}`);
    button.type = 'button';
    button.title = color.name;
    button.setAttribute('aria-label', color.name);
    button.setAttribute('aria-pressed', index === 0);
    button.style.setProperty('--swatch', color.value);
    button.addEventListener('click', () => {
      state.color = color;
      byId('color-name').textContent = color.name;
      for (const swatch of colorNodes) {
        swatch.classList.toggle('selected', swatch === button);
        swatch.setAttribute('aria-pressed', swatch === button);
      }
      viewer?.setColor(color.value);
      renderQuote();
    });
    return button;
  });
  byId('color-name').textContent = state.color.name;
  swatches.replaceChildren(...colorNodes);
}

function modelInputs() {
  const fileInput = byId('file-input');
  let replaceCurrent = false;
  for (const id of ['upload-button', 'add-file', 'empty-upload']) {
    byId(id).addEventListener('click', () => {
      replaceCurrent = false;
      fileInput.click();
    });
  }
  byId('new-print-button').addEventListener('click', () => {
    if (state.busy) return;
    replaceCurrent = true;
    fileInput.click();
  });
  fileInput.addEventListener('change', () => {
    const files = [...fileInput.files];
    fileInput.value = '';
    loadFiles(files, replaceCurrent);
    replaceCurrent = false;
  });
  fileInput.addEventListener('cancel', () => { replaceCurrent = false; });
  byId('demo-button').addEventListener('click', loadDemo);
  for (const tab of document.querySelectorAll('[data-view]')) tab.addEventListener('click', () => setView(tab.dataset.view));
  byId('focus-surface').addEventListener('click', () => {
    if (state.view === 'photo') setView(previousView);
    else {
      previousView = state.view;
      setView('photo');
    }
  });
  const supportStyle = byId('support-style');
  supportStyle.addEventListener('change', () => viewer?.setSupportStyle(supportStyle.value));
  byId('generate-supports').addEventListener('click', () => {
    const result = viewer?.toggleSupports();
    if (!result?.enabled) return;
    const styleLabel = supportStyle.selectedOptions[0].textContent;
    toast(result.count ? `已显示${styleLabel}支撑示意 · ${result.count} 个接触点` : '未找到明显需要从平台支撑的区域。');
  });
  byId('reset-view').addEventListener('click', () => viewer?.reset());
  byId('save-image').addEventListener('click', () => {
    try { viewer?.downloadImage(); } catch { toast('无法导出当前预览图。'); }
  });
  byId('layer-slider').addEventListener('input', event => {
    state.layer = Number(event.target.value) / 100;
    viewer?.setLayer(state.layer);
    renderReadout();
  });
  byId('scale').addEventListener('change', event => {
    const input = event.target;
    const part = getActive();
    if (!previewable(part)) return;
    const factor = input.valueAsNumber / 100;
    if (!validScale(factor)) {
      input.value = inputNumber(part.scale * 100);
      toast('缩放比例可设为 0.01% 到 100,000%。');
      return;
    }
    applyScale(part, factor);
  });
  byId('quantity').addEventListener('change', event => {
    if (!event.target.value || !event.target.checkValidity()) {
      event.target.value = state.quantity;
      toast('请输入 1 到 99 的整数套数。');
      return;
    }
    state.quantity = Number(event.target.value);
    settingChanged();
  });
  byId('infill').addEventListener('change', event => {
    state.infill = Number(event.target.value);
    settingChanged();
  });
  byId('retry-quote').addEventListener('click', renderQuote);

  const dropZone = byId('drop-zone');
  document.addEventListener('dragover', event => {
    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
  });
  document.addEventListener('drop', event => {
    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
  });
  dropZone.addEventListener('dragenter', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dragDepth += 1;
    byId('drag-overlay').hidden = false;
  });
  dropZone.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    byId('drag-overlay').hidden = dragDepth === 0;
  });
  dropZone.addEventListener('drop', event => {
    event.preventDefault();
    dragDepth = 0;
    byId('drag-overlay').hidden = true;
    loadFiles(event.dataTransfer.files);
  });
}

function registerDialogs() {
  for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => {
      const dialog = button.closest('dialog');
      if (dialog.id !== 'order-dialog' || !state.submitting) dialog.close();
    });
  }
  byId('help-button').addEventListener('click', () => byId('help-dialog').showModal());
  byId('check-button').addEventListener('click', () => byId('check-dialog').showModal());

  const orderDialog = byId('order-dialog');
  const orderForm = byId('order-form');
  const formStatus = byId('order-form-status');
  const progress = byId('upload-progress');
  const confirm = byId('confirm-button');
  orderDialog.addEventListener('cancel', event => {
    if (state.submitting) event.preventDefault();
  });
  byId('submit-button').addEventListener('click', () => {
    if (!canSubmit()) return;
    byId('order-summary').textContent = state.parts.length > 1 ? `${state.parts.length} 个模型 · ${state.quantity} 套` : state.parts[0].name;
    byId('order-spec').textContent = `PLA · ${state.color.name} · 0.20 mm · ${state.infill}% 填充`;
    byId('order-total').textContent = Number.isFinite(state.quote.price) ? `¥${money(state.quote.price)}` : '待人工报价';
    formStatus.textContent = '提交后可在「我的订单」查看进度。';
    formStatus.classList.remove('error');
    byId('order-sign-in').hidden = true;
    confirm.textContent = '提交申请';
    orderDialog.showModal();
  });
  orderForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!canSubmit()) return;
    const data = new FormData(orderForm);
    const customer = data.get('customer').trim();
    const contact = data.get('contact').trim();
    if (!customer || !contact) {
      formStatus.textContent = '请填写姓名和联系方式。';
      formStatus.classList.add('error');
      return;
    }
    const draftData = {
      ...quotePayload(), customer, contact, deadline: data.get('deadline'),
      delivery: data.get('delivery'), notes: data.get('notes').trim(),
    };
    const parts = [...state.parts];
    const signature = JSON.stringify([parts.map(part => part.id), draftData]);
    if (submissionAttempt?.signature !== signature) {
      submissionAttempt = { signature, key: uniqueId(), shownPrice: state.quote.price, uploaded: new Set() };
    }
    const attempt = submissionAttempt;
    state.submitting = true;
    confirm.disabled = true;
    byId('submit-button').disabled = true;
    byId('order-sign-in').hidden = true;
    formStatus.classList.remove('error');
    formStatus.textContent = '正在确认当前估价…';
    try {
      const draft = await api('/api/orders', {
        method: 'POST', data: { ...draftData, idempotencyKey: attempt.key },
      });
      const path = `/api/orders/${encodeURIComponent(draft.id)}`;
      if (draft.status === '草稿') {
        if ((Number.isFinite(draft.price) || draft.price === null) && draft.price !== attempt.shownPrice) {
          attempt.shownPrice = draft.price;
          byId('order-total').textContent = Number.isFinite(draft.price) ? `¥${money(draft.price)}` : '待人工报价';
          const note = Number.isFinite(draft.price) ? '估价已更新，请核对金额后再提交。' : '当前订单需人工报价，请确认后再提交。';
          paintQuote({ ...state.quote, price: draft.price, requiresReview: draft.price === null }, note);
          formStatus.textContent = note;
          return;
        }
        for (const [index, part] of parts.entries()) {
          if (attempt.uploaded.has(index)) continue;
          formStatus.textContent = `正在上传模型 ${index + 1} / ${parts.length}…`;
          progress.hidden = false;
          progress.value = 0;
          attempt.startedFiles = true;
          await uploadModel(`${path}/files/${index}`, part.file, bytes => {
            const percent = Math.floor(bytes / part.file.size * 100);
            progress.value = percent;
            formStatus.textContent = `正在上传模型 ${index + 1} / ${parts.length} · ${percent}%`;
          });
          attempt.uploaded.add(index);
        }
        progress.hidden = true;
        formStatus.textContent = '正在提交打印申请…';
        await api(`${path}/submit`, { method: 'POST' });
      }
      submissionAttempt = null;
      orderDialog.close();
      orderForm.reset();
      location.hash = 'orders';
      toast(`已提交申请 ${draft.id}`);
    } catch (error) {
      const signInRequired = error.status === 401;
      const problem = error instanceof TypeError ? '网络连接中断。' : error.message || '提交失败。';
      formStatus.textContent = signInRequired ? '请登录后提交。登录后可重新选择本次模型文件。' : problem;
      if (!signInRequired && attempt.startedFiles) {
        formStatus.textContent += ' 点击「继续提交」可接续上传。';
        confirm.textContent = '继续提交';
      }
      formStatus.classList.add('error');
      byId('order-sign-in').hidden = !signInRequired;
    } finally {
      state.submitting = false;
      progress.hidden = true;
      confirm.disabled = false;
      byId('submit-button').disabled = !canSubmit();
    }
  });
}

function orderCard(order) {
  const card = element('article', 'panel order-card');
  const head = element('header', 'order-card-head');
  const meta = element('div');
  meta.append(element('h2', '', order.id), element('small', '', `${order.customer} · ${order.contact}`));
  const amount = element('div', 'order-amount');
  const price = order.finalPrice ?? order.total;
  if (Number.isFinite(price)) {
    amount.append(element('strong', 'order-card-price', `¥${money(price)}`), element('small', '', order.finalPrice == null ? '预估金额' : '确认金额'));
  } else {
    amount.append(element('span', 'order-state', '待人工报价'));
  }
  head.append(meta, amount);
  const foot = element('footer', 'order-card-footer');
  foot.append(element('span', 'order-state', order.status));
  const partNames = order.parts.map(part => part.name).join('、');
  card.append(head, element('p', '', `${partNames} · ${order.material} · ${order.color} · ${order.quantity} 套`), element('p', '', `${order.delivery} · 最晚 ${order.deadline}`));
  if (order.notes) card.append(element('p', '', order.notes));
  if (order.reviewNotes) card.append(element('p', '', `订单留言 · ${order.reviewNotes}`));
  card.append(foot);
  return card;
}

function signInPath(page) {
  const returnTo = `${location.pathname.replace(/^\/+/, '/')}#${page}`;
  return `/signin-with-chatgpt?return_to=${encodeURIComponent(returnTo)}`;
}

async function renderOrders() {
  const turn = ++orderRefresh;
  const container = byId('orders-list');
  if (!connected) {
    container.replaceChildren(element('div', 'panel orders-empty', '接入打印服务后可查看已提交的订单。'));
    return;
  }
  container.replaceChildren(element('div', 'panel orders-empty', '正在读取订单…'));
  try {
    const { orders } = await api('/api/orders');
    if (turn !== orderRefresh) return;
    const count = byId('order-count');
    count.textContent = orders.length;
    count.hidden = !orders.length;
    container.replaceChildren(...(orders.length ? orders.map(orderCard) : [element('div', 'panel orders-empty', '还没有打印申请。在模型工作台上传模型后即可提交。')]));
  } catch (error) {
    if (turn !== orderRefresh) return;
    const message = element('div', 'panel orders-empty');
    if (error.status === 401) {
      byId('order-count').hidden = true;
      const signIn = element('a', 'button secondary', '登录后查看订单');
      signIn.href = signInPath('orders');
      signIn.target = '_top';
      message.append(signIn);
    } else {
      message.append(element('p', '', error.message || '无法读取订单。'));
      const retry = element('button', 'text-button', '重新加载');
      retry.type = 'button';
      retry.addEventListener('click', renderOrders);
      message.append(retry);
    }
    container.replaceChildren(message);
  }
}

function route() {
  const slug = location.hash.slice(1);
  const page = validPages.includes(slug) ? slug : 'workspace';
  for (const name of validPages) byId(name).hidden = name !== page;
  for (const link of document.querySelectorAll('[data-page]')) {
    const active = link.dataset.page === page;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (page === 'orders') renderOrders();
  if (page === 'workspace') {
    requestAnimationFrame(() => renderReadout());
    renderQuote();
  }
  window.scrollTo(0, 0);
}

hydrateIcons();
byId('order-sign-in').href = signInPath('workspace');
renderOptions();
modelInputs();
registerDialogs();
registerSizeScaling();
window.addEventListener('hashchange', route);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || document.querySelector('dialog[open]')) return;
  if (byId('workspace').hidden) renderOrders();
  else {
    loadPublicConfig();
    renderQuote();
  }
});
try {
  viewer = createViewer(byId('viewer'), { onSupportsChange: paintSupportStatus });
  loadDemo();
} catch (error) {
  renderWorkspace();
  fileMessage(`3D 渲染未能启动。${error.message || '请检查浏览器硬件加速设置。'}`);
}
route();
loadPublicConfig();
