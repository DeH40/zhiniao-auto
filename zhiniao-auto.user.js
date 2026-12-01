// ==UserScript==
// @name         知鸟自动刷课 · 培训班 / 学习地图 (ZhiNiao Auto)
// @namespace    local.zhiniao.auto
// @version      4.5.0
// @description  知鸟 zhi-niao.com 自动完成学习任务（培训班/我的课程/学习地图）+ V4 AI 答题助手（考试只给建议，绝不代替交卷）。
// @match        https://www.zhi-niao.com/*
// @match        https://*.zhi-niao.com/*
// @run-at       document-start
// @license      MIT
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        unsafeWindow
// @connect      *
// @noframes
// @homepageURL  https://github.com/DeH40/zhiniao-auto
// @supportURL   https://github.com/DeH40/zhiniao-auto/issues
// @downloadURL  https://raw.githubusercontent.com/DeH40/zhiniao-auto/main/zhiniao-auto.user.js
// @updateURL    https://raw.githubusercontent.com/DeH40/zhiniao-auto/main/zhiniao-auto.user.js
// ==/UserScript==

/* ------------------------------------------------------------------
 * 术语 / 数据模型（按知鸟接口定的，别自己造词）
 *
 *  培训班   trainingClassId           培训班页面 = #/home/myTrainingCourseList/{classId}
 *           └ GET trainingclass/queryCourse.do?trainingClassId=…
 *              → body[]，每条一个 courseId
 *
 *  学习地图 studymapId                 列表 = #/home/studyMapList
 *           └ POST studymap/queryStudyMapPushStaffList.do
 *              reqStatus=0 未学习 / 1 已学习
 *              → body.list[]，每条一个 studymapId
 *           详情 = #/home/studyDetail/{studymapId}
 *           └ POST studymap/queryStudymapGate.do        → 关卡 gateLevel/gateName/studymapGateId
 *           └ POST studymap/queryStudymapGateTask.do    → taskList[]
 *
 *  任务     resourceId + resourceType   学习地图里每个待学项
 *           resourceType===1 → 课程，resourceId 就是 courseId，可直接开课程详情
 *           其它(测试/问卷/作业) → 要真人做，脚本只跳过
 *
 *  课件     courseWareId                课程详情里真正的视频
 *           详情 = #/home/courseDetail/{courseId}
 *           └ queryStatus.do?courseWareId=…&courseId=…
 *           └ POST reportLearnProgress.do {courseId, courseWareId, latestTime, isPlayEnd}
 *              ← 进度只认 latestTime（最后位置），且必须 ≤ 真实时长，否则被丢弃
 * ------------------------------------------------------------------ */

(function () {
  'use strict';
  // 有了 GM_* 之后脚本跑在沙箱里，页面级对象要走 unsafeWindow
  const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
  if (W.__ZNA__) return;

  const CFG = {
    mode: 'fast',     // fast 快刷 | slow 挂机慢刷
    rate: 1.25,       // 慢刷倍速
    batch: 10,        // 每批处理几个（all=false 时生效）
    all: true,        // 默认全刷
    seekTail: 2,      // 快刷离片尾几秒
    metaTimeout: 30,
    settleMs: 3000,
    fastPer: 12,      // 快刷每项预计耗时(秒)，实测 10-12s
    keepAudible: false, // 后台保活：极低音量占住音频输出，避免后台计时器被节流（会有一点点声音）
    parallel: false,    // 多标签并行：用 localStorage 租约分工，各标签领不同的课
    parallelism: 2,     // 并行度：同时最多有几个标签在跑，多出来的排队
    autoAnswer: false,  // 考试自动答题：自动填入 + 自动下一题（永不交卷）
    autoMinConf: 0.6,   // 自动答题的置信阈值，低于此值停下来等人
    autoNextDelay: 1200,// 填入后隔多久点下一题(ms)
  };
  try { Object.assign(CFG, JSON.parse(localStorage.getItem('zna.cfg') || '{}')); } catch (e) {}
  const saveCfg = () => { try { localStorage.setItem('zna.cfg', JSON.stringify(CFG)); } catch (e) {} };

  // 片长缓存：{ courseId: 秒 }。地图任务接口不带片长，只能边跑边学
  let DUR = {};
  try { DUR = JSON.parse(localStorage.getItem('zna.dur') || '{}'); } catch (e) { DUR = {}; }
  function saveDur(id, sec) {
    if (!id || !isFinite(sec) || sec <= 0) return;
    DUR[id] = Math.round(sec);
    try { localStorage.setItem('zna.dur', JSON.stringify(DUR)); } catch (e) {}
  }
  // 培训班级缓存：{ classId: { n: 待处理节数, mins: 待处理总片长 } }
  let CLS = {};
  try { CLS = JSON.parse(localStorage.getItem('zna.cls') || '{}'); } catch (e) { CLS = {}; }
  function saveCls(id, n, mins) {
    if (!id || !n) return;
    CLS[id] = { n, mins: Math.round(mins || 0) };
    try { localStorage.setItem('zna.cls', JSON.stringify(CLS)); } catch (e) {}
  }

  // 一项的片长（分钟）：接口给的 costTime 优先，其次缓存
  function minsOf(it) {
    if (it && isFinite(it.mins) && it.mins > 0) return it.mins;
    if (it && DUR[it.id]) return DUR[it.id] / 60;
    return 0;
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const logx = (...a) => console.log('%c[知鸟自动]', 'color:#e2004f;font-weight:700', ...a);

  // ==================== 状态 ====================
  let CLASSES = [];        // 我的培训班（state:1 进行中 / 2 已结束）
  let COURSES = [];        // 某个培训班下的课程
  let MYCOURSES = [];      // 我的课程（course/myCoursesList.do）
  let MAPS = [];           // 学习地图
  let GATES = [];          // 当前地图的关卡
  let TASKS = [];          // 当前地图的任务（跨关卡累积）
  let LIST_HASH = '';
  let running = false, stopFlag = false, lastReport = null;
  const ENDED_OK = new Set();   // 收到过 isPlayEnd:1 的 courseId（累计，不只看最后一次）
  const RUN = { start: 0, done: 0, total: 0, kind: null, curId: null };

  // ==================== 1. 钩 XHR ====================
  (function hookXHR() {
    const O = XMLHttpRequest.prototype.open, S = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) {
      const url = String(u || '');
      this.__zurl = url;
      let target = null;
      if (url.includes('trainingclass/queryCourse.do')) target = 'courses';
      else if (url.includes('trainingclass/classList.do')) target = 'classes';
      else if (url.includes('course/myCoursesList.do')) target = 'mycourse';
      else if (url.includes('studymap/queryStudyMapPushStaffList.do')) target = 'maps';
      else if (url.includes('studymap/queryStudymapGateTask.do')) target = 'tasks';
      else if (url.includes('studymap/queryStudymapGate.do')) target = 'gates';
      else if (url.includes('exam/new/getNewExamDetails.do')) target = 'examcfg';
      else if (url.includes('exam/new/queryNewExamPaper.do')) target = 'exampaper';
      else if (url.includes('course/play/queryStatus.do')) target = 'playstatus';
      if (target) {
        this.addEventListener('readystatechange', () => {
          if (this.readyState !== 4) return;
          try {
            const j = JSON.parse(this.responseText);
            take(target, j, this.__zurl);
          } catch (e) {}
        });
      }
      return O.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function (body) {
      if (this.__zurl && this.__zurl.includes('reportLearnProgress') && typeof body === 'string') {
        lastReport = body;
        if (body.indexOf('"isPlayEnd":1') >= 0) {
          try { const j = JSON.parse(body); if (j.courseId) ENDED_OK.add(j.courseId); } catch (e) {}
        }
      }
      return S.apply(this, arguments);
    };
  })();

  function take(kind, j, url) {
    const b = j && j.body;
    if (!b) return;
    if (kind === 'classes' && Array.isArray(b.classArr)) {
      CLASSES = b.classArr.map(c => ({
        id: c.classId,
        name: c.classTitle || c.className || '',
        state: c.classState,                  // 1 进行中 / 2 已结束
      }));
      logx('我的培训班', CLASSES.length);
      setTimeout(prefetchClassSizes, 0);     // 自动补齐各班总片长
    } else if (kind === 'courses' && Array.isArray(b) && b.length) {
      COURSES = b.map(c => ({
        id: c.courseId, name: c.name, done: !!c.haveLearned,
        mins: parseFloat(c.costTime) || 0,
      }));
      logx('培训班课程', COURSES.length);
      // 顺手记下这个班的规模，下次在「培训班列表」页就能预估了
      const m = (location.hash || '').match(/myTrainingCourseList\/(\d+)/);
      if (m) {
        const todo = COURSES.filter(c => !c.done);
        saveCls(m[1], todo.length, todo.reduce((a, c) => a + (isFinite(c.mins) ? c.mins : 0), 0));
      }
    } else if (kind === 'mycourse' && Array.isArray(b.courseArr)) {
      MYCOURSES = b.courseArr.map(c => ({
        id: c.courseId, name: c.courseName || '',
        mins: parseFloat(c.costTime) || 0,
        done: c.isCompleted === true || c.isCompleted === '1'
              || Number(c.learningProgress) >= 100,
      }));
      logx('我的课程', MYCOURSES.length);
    } else if (kind === 'maps' && b.list) {
      MAPS = b.list.map(m => ({
        id: m.studymapId, name: m.name,
        progress: parseInt(m.progress, 10) || 0,
        remain: parseInt(m.remain, 10) || 0,
      }));
      logx('学习地图', MAPS.length);
    } else if (kind === 'gates' && Array.isArray(b)) {
      GATES = b.map(g => ({ id: g.studymapGateId, level: g.gateLevel, name: g.gateName }));
      logx('关卡', GATES.length);
    } else if (kind === 'playstatus') {
      const m = /[?&]courseId=([^&]+)/.exec(url || '');
      PLAY_STATUS.courseId = m ? m[1] : '';
      PLAY_STATUS.latest = +((b || {}).learnProgressLatestTime || 0);
      PLAY_STATUS.maxPlay = +((b || {}).maxPlayTime || 0);
      PLAY_STATUS.ts = Date.now();
    } else if (kind === 'examcfg') {
      EXAM.cfg = b;
      logx('考试配置', { 监考: b.invigilationLevel, 切屏: b.isFlipScreen, 录屏: b.isOpenScreenRecording });
    } else if (kind === 'exampaper') {
      EXAM.paper = b;
      EXAM.attemptId = b.attemptId;
      logx('试卷', (b.questionIdList || []).length, '题');
    } else if (kind === 'tasks' && b.taskList) {
      for (const t of b.taskList) {
        if (!t.resourceId) continue;
        if (TASKS.some(x => x.id === t.resourceId)) continue;
        TASKS.push({
          id: t.resourceId, name: t.taskName || '',
          type: t.resourceType, removed: t.isRemove === 1,
        });
      }
      logx('任务累计', TASKS.length);
    }
    renderPanel();
  }

  // ==================== 1b. 抓请求签名头，用于主动查片长 ====================
  // 平台每个请求带 headermap(nonce+sign) + sid。实测签名**不绑 URL 参数**，
  // 所以抓到一份就能重放任意接口（只读 GET），不必逐个进班。
  let AUTH = null;
  (function hookAuth() {
    const SRH = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
      try {
        if (/^headermap$/i.test(k)) { AUTH = AUTH || {}; AUTH.headermap = v; }
        else if (/^sid$/i.test(k)) { AUTH = AUTH || {}; AUTH.sid = v; }
      } catch (e) {}
      return SRH.apply(this, arguments);
    };
    const of = W.fetch;
    W.fetch = function (input, init) {
      try {
        const h = (init && init.headers) || (input && input.headers);
        if (h) {
          const get = k => (h.get ? h.get(k) : h[k]);
          if (get('headermap')) { AUTH = AUTH || {}; AUTH.headermap = get('headermap'); }
          if (get('sid')) { AUTH = AUTH || {}; AUTH.sid = get('sid'); }
        }
      } catch (e) {}
      return of.apply(this, arguments);
    };
  })();

  const API_BASE = 'https://app-cloud.zhi-niao.com/learn/app/clientapi/';
  async function apiGet(path) {
    if (!AUTH || !AUTH.headermap) return null;
    try {
      const r = await fetch(API_BASE + path + (path.includes('?') ? '&' : '?') + 'os=99',
        { credentials: 'include', headers: AUTH });
      const j = await r.json();
      return j && String(j.code) === '0' ? j.body : null;
    } catch (e) { return null; }
  }

  // ==================== 2. 环境补丁 ====================
  // 已知的干扰弹窗（含"评分/评价"——课程播完后必弹，会盖住页面导致后续找不到 video）
  const BLOCK_WORDS = /窗口最大化|保持最大化|倍速异常|请勿切换|请勿离开|提交评分|课程评分|请评分|评价课程|给个好评/;
  // 这些是业务内容，绝不能删
  const KEEP_WORDS = /考试|答题|问卷|题目|验证码|人脸|实名/;

  /**
   * @param aggressive 运行中传 true：除了已知干扰弹窗，任何短小且非题目类的
   *                   遮罩弹窗一并移除。否则等待循环里会被死锁 30 秒。
   */
  /**
   * 清理干扰弹窗。
   *
   * ⚠️ 绝对不要对 .MuiDialog-root 调 remove()！
   *    这些节点由 React 管理，强行摘掉会让虚拟 DOM 与真实 DOM 失配，
   *    后续 React 卸载时会抛 NotFoundError(removeChild)，整个 SPA 白屏。
   *    只做两件事：① 点它自己的按钮让它正常关闭；② 隐藏 + 穿透点击。
   */
  // 用 CSS 规则而不是行内样式：MUI 每次重渲染会重写 style 属性，
  // 行内 display:none 会被冲掉，!important 才压得住。
  let hideStyleInjected = false;
  function ensureHideStyle() {
    if (hideStyleInjected || !document.head) return;
    const st = document.createElement('style');
    st.id = 'zna-hide-style';
    st.textContent = '[data-znh-hide="1"]{display:none !important;}'
                   + '.MuiBackdrop-root[data-znh-hide="1"]{display:none !important;pointer-events:none !important;}';
    document.head.appendChild(st);
    hideStyleInjected = true;
  }

  function nukeDialogs(aggressive) {
    ensureHideStyle();
    document.querySelectorAll('.MuiDialog-root').forEach(el => {
      const t = (el.textContent || '').trim();
      if (KEEP_WORDS.test(t)) return;
      const known = BLOCK_WORDS.test(t);
      if (!known && !(aggressive && t.length < 300)) return;

      // ① 每个节点只点一次按钮，给 React 一次自己卸载的机会
      if (el.dataset.znhClicked !== '1') {
        const btn = [...el.querySelectorAll('button,[role="button"]')].find(b =>
          /^(知道了|确定|好的|我知道了|提交评分|关闭|×|稍后|跳过|不再提示)$/.test((b.textContent || '').trim()));
        if (btn) { el.dataset.znhClicked = '1'; btn.click(); }
      }

      // ② 打上 CSS 隐藏标记。故意不用"永久跳过"标记——
      //    平台会反复重弹，每次都重新压一次才压得住。
      if (el.dataset.znhHide !== '1') {
        el.dataset.znhHide = '1';
        logx('隐藏阻塞弹窗：' + t.slice(0, 20));
      }
      document.querySelectorAll('.MuiBackdrop-root').forEach(b => {
        if (b.dataset.znhHide !== '1') b.dataset.znhHide = '1';
      });
    });
  }
  ['requestFullscreen', 'webkitRequestFullscreen'].forEach(k => {
    if (HTMLElement.prototype[k]) HTMLElement.prototype[k] = () => Promise.resolve();
  });
  // ==================== 1c. 多标签并行：任务租约 ====================
  // 每个标签有独立 TAB_ID；抢到某个 courseId 的租约才处理它。
  // 租约 90s 过期，运行中每 20s 续一次，标签挂掉后别的标签会自动捡回来。
  const TAB_ID = (() => {
    try {
      let t = sessionStorage.getItem('zna.tab');
      if (!t) { t = Math.random().toString(36).slice(2, 8); sessionStorage.setItem('zna.tab', t); }
      return t;
    } catch (e) { return 'x' + Math.random().toString(36).slice(2, 8); }
  })();
  const LEASE_KEY = 'zna.lease';
  const LEASE_TTL = 90000;

  function readLeases() {
    try { return JSON.parse(localStorage.getItem(LEASE_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function writeLeases(o) {
    try { localStorage.setItem(LEASE_KEY, JSON.stringify(o)); } catch (e) {}
  }
  const leaseAlive = l => !!l && (Date.now() - (l.ts || 0)) < LEASE_TTL;

  function leaseClaim(id) {
    if (!CFG.parallel) return true;
    const all = readLeases();
    for (const k in all) if (!leaseAlive(all[k])) delete all[k];
    if (all[id] && all[id].tab !== TAB_ID && leaseAlive(all[id])) return false;
    all[id] = { tab: TAB_ID, ts: Date.now() };
    writeLeases(all);
    return true;
  }
  function leaseRefresh(id) {
    if (!CFG.parallel || !id) return;
    const all = readLeases();
    if (all[id] && all[id].tab === TAB_ID) { all[id].ts = Date.now(); writeLeases(all); }
  }
  function leaseRelease(id) {
    if (!id) return;
    const all = readLeases();
    if (all[id] && all[id].tab === TAB_ID) { delete all[id]; writeLeases(all); }
  }
  function leasedByOthers() {
    const out = new Set();
    if (!CFG.parallel) return out;
    const all = readLeases();
    for (const k in all) if (leaseAlive(all[k]) && all[k].tab !== TAB_ID) out.add(k);
    return out;
  }
  // ---- 并发槽位：限制同时跑几个标签 ----
  const SLOT_KEY = 'zna.slots';
  const SLOT_TTL = 25000;                 // 槽位 25s 不心跳就作废

  function readSlots() {
    let o = {};
    try { o = JSON.parse(localStorage.getItem(SLOT_KEY) || '{}') || {}; } catch (e) {}
    const now = Date.now();
    for (const k in o) if (now - (o[k].ts || 0) > SLOT_TTL) delete o[k];
    return o;
  }
  function writeSlots(o) { try { localStorage.setItem(SLOT_KEY, JSON.stringify(o)); } catch (e) {} }
  const slotLimit = () => Math.max(1, Math.min(9, +CFG.parallelism || 2));
  function slotCount() { return Object.keys(readSlots()).length; }
  function slotHeldByMe() { return !!readSlots()[TAB_ID]; }

  function slotTryAcquire() {
    if (!CFG.parallel) return true;
    const all = readSlots();
    if (all[TAB_ID]) { all[TAB_ID].ts = Date.now(); writeSlots(all); return true; }
    if (Object.keys(all).length >= slotLimit()) return false;
    all[TAB_ID] = { ts: Date.now() };
    writeSlots(all);
    return true;
  }
  function slotRefresh() {
    if (!CFG.parallel) return;
    const all = readSlots();
    if (all[TAB_ID]) { all[TAB_ID].ts = Date.now(); writeSlots(all); }
  }
  function slotRelease() {
    const all = readSlots();
    if (all[TAB_ID]) { delete all[TAB_ID]; writeSlots(all); }
  }

  function parallelInfo() {
    const all = readLeases();
    const tabs = new Set();
    let mine = 0;
    for (const k in all) {
      if (!leaseAlive(all[k])) continue;
      tabs.add(all[k].tab);
      if (all[k].tab === TAB_ID) mine++;
    }
    return { tabs: tabs.size, mine };
  }

  // ==================== 2b. 后台播放保活 ====================
  // 后台刷课的 6 个坑，逐个堵：
  //   ① 页面被判定 hidden → 平台主动暂停
  //   ② visibilitychange / blur / pagehide 事件被平台监听
  //   ③ 后台 requestAnimationFrame 不再触发 → 用 rAF 计时的播放器会"卡住"
  //   ④ 平台调用 video.pause() 停掉播放
  //   ⑤ 后台计时器被节流到 1 次/分钟 → 看门狗变瘸子
  //   ⑥ 静音播放不算"有声"，仍会被 intensive throttling 盯上

  // 真实的可见性（从原始 getter 读，绕过我们自己的伪造）
  const _hiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
  function realHidden() {
    try { return _hiddenDesc ? _hiddenDesc.get.call(document) : false; } catch (e) { return false; }
  }

  // ① 伪造"始终可见 + 始终有焦点"
  try {
    Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
    Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
    Object.defineProperty(document, 'webkitHidden', { get: () => false, configurable: true });
    document.hasFocus = () => true;
  } catch (e) {}

  // ② 运行中吞掉 visibilitychange / blur / pagehide（捕获阶段先手）
  const SWALLOW = ['visibilitychange', 'webkitvisibilitychange', 'blur', 'pagehide', 'freeze'];
  SWALLOW.forEach(t => {
    const h = e => { if (running) e.stopImmediatePropagation(); };
    document.addEventListener(t, h, true);
    window.addEventListener(t, h, true);
  });

  // ③ 后台 rAF 停摆 → 用 setTimeout 顶（很多播放器的进度计时依赖 rAF）
  const _raf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  if (_raf) {
    window.requestAnimationFrame = cb => realHidden()
      ? setTimeout(() => cb(performance.now()), 32)
      : _raf(cb);
  }

  // ④ 后台时禁止平台 pause()（只看当前这一个视频，避免影响切课程时的正常卸载）
  const _pause = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.pause = function () {
    try {
      if (running && realHidden() && this === getVideo() && !this.ended) return;
    } catch (e) {}   // getVideo 尚未初始化时别炸
    return _pause.apply(this, arguments);
  };

  // ⑤ Worker 心跳：后台主线程计时器被节流时，worker 里的 setInterval 相对更稳
  let heartbeat = null;
  function startHeartbeat(fn, ms) {
    if (heartbeat) return;
    try {
      const src = 'let t;onmessage=e=>{' +
        "if(e.data==='start'){t=setInterval(()=>postMessage(0)," + ms + ');}' +
        "if(e.data==='stop'){clearInterval(t);}};";
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      w.onmessage = () => { try { fn(); } catch (e) {} };
      w.postMessage('start');
      heartbeat = w;
    } catch (e) { /* CSP 禁 blob worker 时静默降级到主线程 interval */ }
  }

  // ⑥ 可选：轻微有声，避免被当成"静音后台页"重点节流
  function applyAudible(v) {
    if (!v) return;
    if (CFG.keepAudible) {
      if (v.muted) v.muted = false;
      if (v.volume > 0.02) v.volume = 0.01;
    } else if (!v.muted) {
      v.muted = true;
    }
  }
  setInterval(() => nukeDialogs(running), 800);

  // 考试页会全局禁用粘贴/右键/选中（copyPasteEnabled: 0），连我们面板里的输入框都中招。
  // 脚本在 document-start 注册，捕获阶段比应用层监听更早，抢先吞掉事件即可。
  (function shieldOurUI() {
    const OURS = '#zna-panel, #zna-ai-card, #zna-launcher';
    const mine = t => !!(t && t.closest && t.closest(OURS));
    ['paste', 'copy', 'cut', 'contextmenu', 'selectstart', 'dragstart'].forEach(type => {
      const h = e => {
        if (!mine(e.target)) return;
        e.stopImmediatePropagation();       // 不让页面层再拦（含 preventDefault）
      };
      window.addEventListener(type, h, true);
      document.addEventListener(type, h, true);
    });
    // Ctrl+V 有时被 keydown 拦，只放行我们自己的输入框
    ['keydown', 'keypress'].forEach(type => {
      const h = e => {
        if (!mine(e.target)) return;
        if ((e.ctrlKey || e.metaKey) && /^[vVcCxXaA]$/.test(e.key)) e.stopImmediatePropagation();
      };
      window.addEventListener(type, h, true);
      document.addEventListener(type, h, true);
    });
  })();

  // 播放看门狗：只要在跑，视频被暂停就拉起来（不管走到哪一步、有没有弹窗）
  let resumeCount = 0, lastResumeLog = 0;
  function playbackWatchdog() {
    if (!running) return;
    refreshLiveUI();
    if (RUN.curId && Math.random() < 0.05) leaseRefresh(RUN.curId);   // 约 20s 续一次
    if (Math.random() < 0.2) slotRefresh();                          // 约 5s 续一次槽位
    const v = getVideo();
    if (!v || !isFinite(v.duration) || v.duration <= 0 || v.ended) return;

    const wantRate = CFG.mode === 'fast' ? 1 : CFG.rate;
    if (Math.abs(v.playbackRate - wantRate) > 0.05) {
      try { v.playbackRate = wantRate; } catch (e) {}
    }

    applyAudible(v);

    if (v.paused) {
      try { if (!CFG.keepAudible) v.muted = true; } catch (e) {}
      const pr = v.play();
      if (pr && pr.then) {
        pr.then(() => {
          resumeCount++;
          if (Date.now() - lastResumeLog > 8000) {
            lastResumeLog = Date.now();
            log(`检测到暂停，已自动恢复（累计 ${resumeCount} 次）`, 'ok');
          }
        }).catch(() => {
          // 被浏览器自动播放策略拦下时，退而求其次点播放按钮
          const btn = document.querySelector('.vjs-big-play-button, .vjs-play-control');
          if (btn) btn.click();
        });
      }
    }
  }
  setInterval(playbackWatchdog, 1000);
  startHeartbeat(playbackWatchdog, 1000);   // 后台主线程被节流时的备份心跳

  // 冻结看门狗：只跑在主线程。浏览器把后台标签"睡眠"后，主线程计时器会停，
  // 用相邻两次 tick 的间隔就能抓到；worker 心跳不受影响，所以不能用它来测。
  let lastMainTick = Date.now(), lastFreezeWarn = 0;
  setInterval(() => {
    const now = Date.now();
    const gap = now - lastMainTick;
    lastMainTick = now;
    if (!running || gap < 15000) return;
    if (now - lastFreezeWarn < 300000) return;      // 5 分钟最多提醒一次
    lastFreezeWarn = now;
    log(`⚠ 主线程卡了 ${Math.round(gap / 1000)} 秒，标签页可能被浏览器冻结了`, 'bad');
    log('请关闭「睡眠标签页 / 内存节省 / 标签页卸载」，否则长任务会断', 'bad');
  }, 1000);

  // 白屏看门狗：SPA 崩了（React 容器被清空）就自动重载，避免整批任务陪着一起死
  let lastReload = 0;
  setInterval(() => {
    if (!running) return;
    const txt = (document.body.innerText || '').trim();
    const dead = txt.length < 30 && !document.querySelector('video');
    if (!dead) return;
    if (Date.now() - lastReload < 60000) return;   // 一分钟内最多救一次
    lastReload = Date.now();
    logx('检测到白屏，自动重载页面');
    setTimeout(() => location.reload(), 500);
  }, 3000);

  // ==================== 3. 通用工具 ====================
  const getVideo = () => {
    const v = document.querySelector('#course-video_html5_api')
           || document.querySelector('video.vjs-tech') || document.querySelector('video');
    return v && v.tagName === 'VIDEO' ? v : null;
  };
  // 全部 / 限额
  const cap = arr => (CFG.all ? arr : arr.slice(0, CFG.batch));

  // ---- 耗时预测 ----
  const dur = sec => {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), x = sec % 60;
    return h ? `${h}小时${m}分` : m ? `${m}分${x ? x + '秒' : ''}` : `${x}秒`;
  };

  // 当前入口下「这一批要跑什么」
  function pendingList() {
    const k = currentKind();
    const taken = leasedByOthers();          // 并行时排除已被其它标签领走的
    const free = arr => arr.filter(c => !taken.has(c.id));
    if (k === 'map') return free(TASKS.filter(t => !t.removed && t.type === 1));
    if (k === 'classlist') return CLASSES.filter(c => +c.state === 1);
    if (k === 'mycourse') return cap(free(MYCOURSES.filter(c => !c.done)));
    return cap(free(COURSES.filter(c => !c.done)));
  }

  // 统一统计：n = 待处理「节」数（不是"个培训班"），sumMin = 总片长(分钟)
  function stats() {
    const k = currentKind();

    // 培训班列表：单位是「班」，要换算成节数
    if (k === 'classlist') {
      const cls = cap(CLASSES.filter(c => +c.state === 1));
      const known = cls.filter(c => CLS[c.id] && CLS[c.id].n > 0);
      const perN = known.length ? known.reduce((a, c) => a + CLS[c.id].n, 0) / known.length : 0;
      const perM = known.length ? known.reduce((a, c) => a + CLS[c.id].mins, 0) / known.length : 0;
      // 「每批」= 总共多少节，跨班累计
      const allN = perN * cls.length;
      const effN = CFG.all ? allN : Math.min(CFG.batch, allN);
      const effM = allN > 0 ? perM * cls.length * (effN / allN) : 0;
      return {
        n: Math.round(effN),
        sumMin: effM,
        known: known.length, total: cls.length, byClass: true,
      };
    }

    const list = pendingList();
    const mins = list.map(minsOf);
    const ok = mins.filter(m => m > 0);
    const perM = ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : 0;
    return {
      n: list.length,
      sumMin: ok.reduce((a, b) => a + b, 0) + perM * (list.length - ok.length),
      known: ok.length, total: list.length, byClass: false,
    };
  }

  function estText() {
    const st = stats();

    if (running) {
      const ela = dur((Date.now() - RUN.start) / 1000);
      const left = Math.max(0, RUN.total - RUN.done);
      return left ? `剩余 ${left} 节 · 已用 ${ela}` : `收尾中 · 已用 ${ela}`;
    }

    if (!st.n) {
      if (!st.total) return '';
      return st.byClass
        ? (prefetching ? '正在预取各班课程…' : '暂无片长数据（签名头未捕获，刷新页面）')
        : '暂无片长数据，慢刷耗时无法预估';
    }

    let out = `快刷 ≈ ${dur(st.n * CFG.fastPer)}`;
    if (st.sumMin > 0) {
      out += ` · 慢刷 ${CFG.rate}x ≈ ${dur(st.sumMin * 60 / CFG.rate)}`;
      if (st.byClass && st.known < st.total) out += ` (${st.known}/${st.total} 班已统计，余按均值补)`;
      else if (!st.byClass && st.known < st.total) out += ` (${st.known}/${st.total} 已知片长，余按均值补)`;
    } else {
      out += ' · 慢刷 片长未知';
    }
    if (st.byClass) out += ` · 共 ${st.n} 节`;
    return out;
  }

  const mmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  async function waitFor(fn, sec) {
    const t0 = Date.now();
    while (Date.now() - t0 < sec * 1000) {
      if (stopFlag) return null;
      nukeDialogs(running);
      const r = fn();
      if (r) return r;
      await sleep(300);
    }
    return null;
  }

  async function waitSeekable(v, sec) {
    const t0 = Date.now();
    while (Date.now() - t0 < sec * 1000) {
      if (stopFlag) return false;
      if (v.readyState >= 2) return true;
      await sleep(250);
    }
    return v.readyState >= 1;
  }

  // 跳转会被 App 回弹，设完要校验 + 重试
  async function seekTo(v, target, tries) {
    for (let i = 0; i < tries; i++) {
      if (stopFlag) return false;
      const el = getVideo() || v;
      try { el.currentTime = target; } catch (e) {}
      try { await el.play(); } catch (e) {}
      await sleep(700);
      if ((getVideo() || el).currentTime >= target - 5) return true;
    }
    return false;
  }

  // 课程详情页目录里如果已经挂了「已學」徽章，说明这节刷完了（列表快照可能过期）
  function badgeDone() {
    return [...document.querySelectorAll('span,div,i')].some(e =>
      e.children.length === 0 && /^(已學|已学|已完成|已完成学习)$/.test((e.textContent || '').trim()));
  }

  // ==================== 4. 完成一个课程（双入口共用） ====================
  async function finishCourse(courseId, label, tag, exitHash) {
    RUN.curId = courseId;
    leaseRefresh(courseId);
    setStatus(`${tag} 打开 ${label.slice(0, 18)}`);
    PLAY_STATUS.courseId = '';
    location.hash = `#/home/courseDetail/${courseId}`;
    await sleep(1200);

    // ① 目录里已有「已學」徽章 → 直接跳过，不浪费时间播
    if (await waitFor(() => (badgeDone() ? true : null), 4)) {
      log(`${tag} ${label.slice(0, 16)} 已是已学状态，跳过`, 'ok');
      leaseRelease(courseId);
      RUN.curId = null;
      return true;
    }

    const v = await waitFor(() => {
      const el = getVideo();
      return el && isFinite(el.duration) && el.duration > 5 ? el : null;
    }, CFG.metaTimeout);

    if (!v) {
      const blocked = document.querySelector('.MuiDialog-root');
      log(`${tag} ✗ ${label.slice(0, 16)} ${blocked ? '被弹窗挡住' : '无视频/超时'}`, 'bad');
      return false;
    }

    // ② 服务端记录的位置已经接近片尾 → 也视为完成（徽章没渲染出来时的兜底）
    if (PLAY_STATUS.courseId === courseId && PLAY_STATUS.latest > 0 &&
        PLAY_STATUS.latest >= v.duration - 10) {
      log(`${tag} 服务端进度 ${mmss(PLAY_STATUS.latest)}/${mmss(v.duration)}，已学，跳过`, 'ok');
      leaseRelease(courseId);
      RUN.curId = null;
      return true;
    }

    const d = v.duration, fast = CFG.mode === 'fast';
    saveDur(courseId, d);                 // 学到就存，下次估得准
    applyAudible(v);
    try { v.playbackRate = fast ? 1 : CFG.rate; } catch (e) {}

    if (fast) {
      await waitSeekable(v, 10);
      const ok = await seekTo(v, Math.max(1, d - CFG.seekTail), 8);
      log(`${tag} ${mmss(d)} 跳到 ${mmss((getVideo() || v).currentTime)}${ok ? '' : ' ⚠回弹'}`);
    } else {
      log(`${tag} ${mmss(d)} @${CFG.rate}x 约需 ${Math.ceil(d / CFG.rate / 60)} 分`);
      await v.play().catch(() => {});
    }

    // 按 1x 估上限：慢刷倍速只快不慢（输入框 min=1），
    // 这样中途把倍速调低也不会被误判「未播完」而跳过。
    const limit = (fast ? 40 : Math.ceil(d) + 180) * 1000;
    const t0 = Date.now();
    let lastTick = 0;
    let done = false;
    while (Date.now() - t0 < limit) {
      if (stopFlag) return false;
      nukeDialogs(true);
      const el = getVideo();
      if (!el) break;
      if (el.ended || (isFinite(el.duration) && el.currentTime >= el.duration - 0.3)) { done = true; break; }
      if (el.paused) el.play().catch(() => {});
      if (!fast && Math.abs(el.playbackRate - CFG.rate) > 0.05) el.playbackRate = CFG.rate;
      if (!fast && Date.now() - lastTick > 2000) {
        lastTick = Date.now();
        setStatus(`${tag} ${mmss(el.currentTime)} / ${mmss(el.duration)} · ${CFG.rate}x`);
      }
      await sleep(500);
    }
    if (!done) { log(`${tag} ✗ ${label.slice(0, 16)} 未播完`, 'bad'); return false; }

    await sleep(CFG.settleMs);
    // 平台的 isPlayEnd:1 是在**离开课程页**时才补发的，
    // 所以先切走再判定，否则永远读到空。
    if (exitHash) { location.hash = exitHash; await sleep(1400); }
    const ok = ENDED_OK.has(courseId);
    leaseRelease(courseId);
    RUN.curId = null;
    log(`${tag} ${ok ? '✓' : '?'} ${label.slice(0, 16)}`, ok ? 'ok' : 'bad');
    return ok;
  }

  // ==================== 5. 培训班入口 ====================
  async function runClass(budget) {
    if (!COURSES.length) {
      if (!location.hash.includes('myTrainingCourseList')) {
        log('先去培训班的课程列表页', 'bad');
        return 0;
      }
      await waitFor(() => COURSES.length, 10);
    }
    LIST_HASH = location.hash.includes('myTrainingCourseList') ? location.hash : LIST_HASH;
    // budget 未定义 = 单独在培训班页运行，按「每批」截断；
    // 由 runClassList 调用时传剩余总预算，跨班连续消耗
    const limit = budget === undefined
      ? (CFG.all ? Infinity : CFG.batch)
      : budget;
    const todo = COURSES.filter(c => !c.done).slice(0, Math.max(0, limit));
    if (!todo.length) { log('培训班已全部完成 🎉', 'ok'); return 0; }

    let ok = 0;
    for (let i = 0; i < todo.length; i++) {
      if (stopFlag) break;
      if (!leaseClaim(todo[i].id)) { log(`[${i + 1}/${todo.length}] 已被其它标签领走，跳过`); continue; }
      if (await finishCourse(todo[i].id, todo[i].name, `[${i + 1}/${todo.length}]`, LIST_HASH || '#/home/myCourse')) ok++;
      RUN.done = i + 1;
      renderPanel();
    }
    return ok;
  }

  // 开始前用接口重拉一次完成状态：列表快照可能过期（别的标签/设备先刷完了）
  async function refreshDoneState() {
    if (!AUTH) return false;
    const h = location.hash || '';
    const m = h.match(/myTrainingCourseList\/(\d+)/);
    if (m) {
      const body = await apiGet(`trainingclass/queryCourse.do?trainingClassId=${m[1]}`);
      if (Array.isArray(body) && body.length) {
        const before = COURSES.filter(c => c.done).length;
        COURSES = body.map(c => ({
          id: c.courseId, name: c.name, done: !!c.haveLearned,
          mins: parseFloat(c.costTime) || 0,
        }));
        const after = COURSES.filter(c => c.done).length;
        if (after > before) log(`状态已刷新：新增 ${after - before} 节为已完成`, 'ok');
        renderPanel();
        return true;
      }
    }
    if (h.includes('myCourse')) {
      const body = await apiGet('course/myCoursesList.do?required=-1&sortType=1&curPage=1&numPerPage=30');
      if (body && Array.isArray(body.courseArr)) {
        const before = MYCOURSES.filter(c => c.done).length;
        MYCOURSES = body.courseArr.map(c => ({
          id: c.courseId, name: c.courseName || '', mins: parseFloat(c.costTime) || 0,
          done: c.isCompleted === true || c.isCompleted === '1' || Number(c.learningProgress) >= 100,
        }));
        const after = MYCOURSES.filter(c => c.done).length;
        if (after > before) log(`状态已刷新：新增 ${after - before} 节为已完成`, 'ok');
        renderPanel();
        return true;
      }
    }
    return false;
  }

  // ==================== 5. 预取：不进班也算得出总时长 ====================
  let prefetching = false;
  async function prefetchClassSizes() {
    if (prefetching || !AUTH) return;
    const need = CLASSES.filter(c => +c.state === 1)
                         .filter(c => !CLS[c.id] || !CLS[c.id].n);
    if (!need.length) return;

    prefetching = true;
    setStatus(`预取课程数 0/${need.length}`);
    let i = 0;
    for (const c of need) {
      const body = await apiGet(`trainingclass/queryCourse.do?trainingClassId=${c.id}`);
      if (Array.isArray(body) && body.length) {
        const todo = body.filter(x => !x.haveLearned);
        saveCls(c.id, todo.length,
          todo.reduce((a, x) => a + (parseFloat(x.costTime) || 0), 0));
      }
      setStatus(`预取课程数 ${++i}/${need.length}`);
      renderPanel();
    }
    prefetching = false;
    setStatus('');
    renderPanel();
  }

  // ==================== 5a. 我的课程入口 ====================
  async function runMyCourse() {
    if (!MYCOURSES.length) {
      if (!location.hash.includes('myCourse')) { log('先打开「我的课程」页面', 'bad'); return 0; }
      await waitFor(() => MYCOURSES.length, 12);
    }
    const todo = cap(MYCOURSES.filter(c => !c.done));
    if (!todo.length) { log('我的课程已全部完成 🎉', 'ok'); return 0; }

    let ok = 0;
    for (let i = 0; i < todo.length; i++) {
      if (stopFlag) break;
      if (!leaseClaim(todo[i].id)) { log(`[${i + 1}/${todo.length}] 已被其它标签领走，跳过`); continue; }
      if (await finishCourse(todo[i].id, todo[i].name, `[${i + 1}/${todo.length}]`, '#/home/myCourse')) ok++;
      RUN.done = i + 1;
      renderPanel();
    }
    return ok;
  }

  // ==================== 5b. 我的培训班列表入口 ====================
  // 页面上只有 classId 藏在路由里，卡片本身不带，所以靠 classList.do 抓
  async function runClassList() {
    if (!CLASSES.length) await waitFor(() => CLASSES.length, 12);
    if (!CLASSES.length) { log('没抓到培训班列表，刷新页面重试', 'bad'); return 0; }

    const active = CLASSES.filter(c => +c.state === 1);   // 接口给的是字符串 '1'
    if (!active.length) { log('没有进行中的培训班', 'ok'); return 0; }
    log(`进行中 ${active.length} 个培训班`);

    let ok = 0;
    let budget = CFG.all ? Infinity : CFG.batch;   // 「每批」= 总共刷多少节，跨班累计
    for (const c of active) {
      if (stopFlag || budget <= 0) break;
      log(`▸ ${c.name.slice(0, 20)}`);
      COURSES = [];
      location.hash = `#/home/myTrainingCourseList/${c.id}`;
      await sleep(2000);
      await waitFor(() => COURSES.length, 15);
      if (!COURSES.length) { log('  课程列表拿不到，跳过', 'bad'); continue; }
      LIST_HASH = location.hash;
      const got = await runClass(budget);
      ok += got;
      if (isFinite(budget)) budget -= got;
    }
    location.hash = '#/home/myTrainingClass';
    return ok;
  }

  // ==================== 6. 学习地图入口 ====================
  // 地图详情页里，关卡的点开才会请求 taskList，所以要逐关点一遍
  async function collectTasks() {
    TASKS = [];
    await sleep(1500);
    for (const g of GATES) {
      if (stopFlag) break;
      const done = await waitFor(() => {
        // 详情页上的标签是「第 N 关」，gateName 只在展开后出现，所以两种都试
        const want = [g.name, `第 ${g.level} 关`, `第${g.level}关`, `${g.level}`];
        const el = [...document.querySelectorAll('div,span,p,h1,h2,h3,li')].find(e =>
          e.children.length === 0 && want.includes((e.textContent || '').trim()));
        if (!el) return null;
        el.click();
        return true;
      }, 6);
      if (!done) continue;
      await sleep(2200);
    }
    return TASKS;
  }

  async function runMap() {
    if (!MAPS.length) {
      location.hash = '#/home/studyMapList';
      await sleep(2500);
      MAPS = [];
      await waitFor(() => MAPS.length, 12);
    }
    // 只挑有剩余量的地图；remain 为负 = 已过期
    const todoMaps = cap(MAPS.filter(m => m.remain > 0 || m.progress < 100));
    if (!todoMaps.length) { log('没有进行中的学习地图', 'ok'); return 0; }

    let ok = 0;
    for (const m of todoMaps) {
      if (stopFlag) break;
      log(`地图 ${m.name.slice(0, 20)} (${m.progress}%)`);
      GATES = []; TASKS = [];
      location.hash = `#/home/studyDetail/${m.id}`;
      await sleep(2500);
      await waitFor(() => GATES.length, 12);
      if (!GATES.length) { log('  拿不到关卡，跳过', 'bad'); continue; }

      await collectTasks();
      const courses = cap(TASKS.filter(t => !t.removed && t.type === 1));
      const others = TASKS.filter(t => t.type !== 1);
      log(`  任务 ${TASKS.length} 个：课程 ${courses.length}，其它 ${others.length}（测试/问卷需真人做）`);

      for (let i = 0; i < courses.length; i++) {
        if (stopFlag) break;
        if (!leaseClaim(courses[i].id)) { log(`  [${i + 1}/${courses.length}] 已被其它标签领走`, 'bad'); continue; }
        if (await finishCourse(courses[i].id, courses[i].name, `  [${i + 1}/${courses.length}]`,
                               `#/home/studyDetail/${m.id}`)) ok++;
        RUN.done = i + 1;
      }
      location.hash = `#/home/studyDetail/${m.id}`;
      await sleep(1500);
      renderPanel();
    }
    return ok;
  }

  // ==================== 7. 入口调度 ====================
  function detect() {
    const h = location.hash;
    if (h.includes('studyMap') || h.includes('studyDetail')) return 'map';
    if (h.includes('myTrainingCourseList') || h.includes('courseDetail')) return 'class';
    if (h.includes('myTrainingClass')) return 'classlist';
    if (h.includes('myCourse')) return 'mycourse';
    return 'unknown';
  }

  async function run() {
    if (running) return;

    const kind = currentKind() || detect();
    const kindName = { map: '学习地图', classlist: '培训班列表', mycourse: '我的课程' }[kind] || '培训班';
    const est = estText();                       // 必须在 running=true 之前算，否则会走"已用"分支

    running = true; stopFlag = false;

    // 并行度控制：槽位满了就排队等，最多等 10 分钟
    if (CFG.parallel && !slotTryAcquire()) {
      log(`并行度已满（${slotCount()}/${slotLimit()}），排队等空位…`);
      setStatus(`排队中 ${slotCount()}/${slotLimit()}`);
      const got = await waitFor(() => slotTryAcquire(), 600);
      if (!got) {
        log('等不到空位，已取消', 'bad');
        running = false; setStatus(''); renderPanel();
        return;
      }
      log('拿到空位，开始', 'ok');
    }

    try { await refreshDoneState(); } catch (e) {}   // 先对齐服务端状态

    RUN.kind = kind;
    RUN.total = stats().n || pendingList().length;   // 按「节」计，不是按「班」计
    RUN.start = Date.now(); RUN.done = 0;
    renderPanel();

    log(`开始 · ${kindName} · ${CFG.mode === 'fast' ? '快刷' : '慢刷 ' + CFG.rate + 'x'}`);
    if (est) log(`预计 ${est}`);

    try {
      const ok = kind === 'map' ? await runMap()
               : kind === 'classlist' ? await runClassList()
               : kind === 'mycourse' ? await runMyCourse()
               : await runClass();
      const ela = (Date.now() - RUN.start) / 1000;
      log(`本批结束 ${ok} 个 · 实耗 ${dur(ela)}`, 'ok');
    } catch (e) {
      log(`✗ ${String(e.message || e).slice(0, 60)}`, 'bad');
    }

    running = false;
    RUN.kind = null;
    slotRelease();
    leaseRelease(RUN.curId);
    setStatus('');
    renderPanel();
  }

  function currentKind() {
    if (running && RUN.kind) return RUN.kind;   // 运行中锁定入口类型，避免跳到 courseDetail 后误判"未见入口页"
    const h = location.hash;
    if (h.includes('studyMap') || h.includes('studyDetail')) return 'map';
    if (h.includes('myTrainingCourseList')) return 'class';
    if (h.includes('myTrainingClass')) return 'classlist';
    if (h.includes('myCourse')) return 'mycourse';
    return null;
  }

  // ==================== 7b. AI 答题助手（V4） ====================
  // 边界：正式考试**只给建议 + 解析**，选答由用户点，交卷永不自动。
  const EXAM = { cfg: null, paper: null, attemptId: '', seen: new Map(), asking: false, card: null };
  // 服务端记录的最后播放位置：用来判断"这节其实已经刷完了"
  const PLAY_STATUS = { courseId: '', latest: 0, maxPlay: 0, ts: 0 };

  const LLM = {
    baseURL: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    timeoutMs: 12000,
    maxTokens: 400,
    temperature: 0.2,
  };
  function loadLLM() {
    try {
      const saved = (typeof GM_getValue === 'function')
        ? GM_getValue('zna.llm', null)
        : JSON.parse(localStorage.getItem('zna.llm') || 'null');
      if (saved) Object.assign(LLM, saved);
    } catch (e) {}
  }
  function saveLLM() {
    try {
      if (typeof GM_setValue === 'function') GM_setValue('zna.llm', LLM);
      else localStorage.setItem('zna.llm', JSON.stringify(LLM));
    } catch (e) {}
  }
  loadLLM();

  // GM_xmlhttpRequest 绕 CORS；没有 GM 时回落 fetch（只对允许 CORS 的端点/本地 mock 有效）
  function httpPost(url, headers, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'POST', url, headers, data: body, timeout: timeoutMs || 12000,
          onload: r => resolve({ status: r.status, text: r.responseText }),
          onerror: () => reject(new Error('网络错误')),
          ontimeout: () => reject(new Error('请求超时')),
          onabort: () => reject(new Error('已中止')),
        });
      } else {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs || 12000);
        W.fetch(url, { method: 'POST', headers, body, signal: ctrl.signal })
          .then(async r => resolve({ status: r.status, text: await r.text() }))
          .catch(e => reject(new Error(e.name === 'AbortError' ? '请求超时' : '网络错误')))
          .finally(() => clearTimeout(t));
      }
    });
  }

  const LLM_PROMPT = (q) => {
    const multi = /多選|多选/.test(q.type || '');
    const judge = /判斷|判断/.test(q.type || '');
    return `你是课程答题助手。请从选项中选出正确答案。

只输出一个 json 对象，不要任何多余文字：
{"choice": ${multi ? '[1,3]' : '1'}, "confidence": 0.8, "why": "<30 字以内依据>"}

规则：
- 题型是「${q.type || '单选题'}」${judge ? '，是判断题，choice 必须是单个整数（1=正确/对，2=错误/错）'
      : multi ? '，是多选题，choice 必须是数组，可含多个序号' : '，是单选题，choice 必须是单个整数'}
- choice 用选项序号（从 1 开始），必须落在 1~${q.opts.length} 之间
- confidence 是 0~1 的小数，表示你有多确定

【题干】${q.stem}
【选项】
${q.opts.map((o, i) => `${i + 1}. ${o.text}`).join('\n')}`;
  };

  // 单次调用；端点不支持 response_format 时自动回退
  async function callLLM(messages, opts) {
    const url = LLM.baseURL.replace(/\/+$/, '') + '/chat/completions';
    const mk = (withJson) => JSON.stringify(Object.assign({
      model: LLM.model,
      temperature: 0,                       // 答题要确定性，不要发散
      max_tokens: opts.maxTokens || LLM.maxTokens,
      messages,
    }, withJson ? { response_format: { type: 'json_object' } } : {}));

    const headers = {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + LLM.apiKey,
    };
    let r = await httpPost(url, headers, mk(true), opts.timeout || LLM.timeoutMs);
    if (r.status === 400 && /response_format|json_object/i.test(r.text || '')) {
      logx('端点不支持 response_format，回退普通模式');
      r = await httpPost(url, headers, mk(false), opts.timeout || LLM.timeoutMs);
    }
    return r;
  }

  // 仅在失败时用：直接重问一遍，提示要修正（DeepSeek JSON 模式偶发空内容）
  function looksLikeJsonEmpty(t) {
    const c = (t || '').trim();
    return c === '' || c === '""' || c === '{}';
  }

  const stripFence = t => {
    const m = /```(?:json)?\s*([\s\S]*?)```/i.exec(t || '');
    return m ? m[1] : (t || '');
  };

  function parseChoice(raw, opts) {
    const txt = stripFence(raw).trim();
    let obj = null;
    try { obj = JSON.parse(txt); } catch (e) {}

    if (!obj) {
      // 收紧兜底：只认 "choice"/"answer" 键，绝不裸猜数字
      const m = /"(?:choice|choices|answer)"\s*:\s*"?\[?([\d,\s]+)\]?"?/i.exec(txt);
      if (m) {
        const nums = m[1].split(',').map(x => parseInt(x, 10)).filter(n => n > 0);
        if (nums.length) obj = { choice: nums.length > 1 ? nums : nums[0] };
      }
    }
    if (!obj) return null;

    let arr = Array.isArray(obj.choice) ? obj.choice
            : Array.isArray(obj.choices) ? obj.choices
            : [obj.choice];
    arr = [...new Set(arr.map(n => parseInt(n, 10)).filter(n => n >= 1 && n <= opts.length))];
    if (!arr.length) return null;

    return {
      idxs: arr.sort((a, b) => a - b),
      keys: arr.map(n => opts[n - 1].key).join(''),
      confidence: Math.max(0, Math.min(1, +obj.confidence || 0)),
      why: String(obj.why || '').slice(0, 120),
    };
  }

  async function askLLM(q) {
    if (!LLM.apiKey) throw new Error('未配置 API Key');
    const sys = { role: 'system', content: '你只输出 json，不解释、不加代码块。' };
    const user = { role: 'user', content: LLM_PROMPT(q) };

    let r = await callLLM([sys, user], {});
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`HTTP ${r.status} ${String(r.text || '').slice(0, 80)}`);
    }
    let content = '';
    try {
      const j = JSON.parse(r.text);
      content = (((j.choices || [])[0] || {}).message || {}).content || '';
    } catch (e) { throw new Error('响应不是 JSON'); }

    let ans = parseChoice(content, q.opts);

    // 空内容 / 解析失败 → 一次修复重试
    if (!ans) {
      const reason = looksLikeJsonEmpty(content) ? '上次输出为空' : `上次输出无法解析：${String(content).slice(0, 60)}`;
      logx(reason + '，重试一次');
      r = await callLLM([sys, user, { role: 'assistant', content: String(content).slice(0, 200) },
                         { role: 'user', content: reason + '。请严格只输出 json 对象。' }],
                        { maxTokens: Math.max(LLM.maxTokens, 600) });
      if (r.status >= 200 && r.status < 300) {
        try {
          const j2 = JSON.parse(r.text);
          content = (((j2.choices || [])[0] || {}).message || {}).content || '';
          ans = parseChoice(content, q.opts);
        } catch (e) {}
      }
    }
    if (!ans) throw new Error('模型输出无法解析（已重试）');
    return ans;
  }

  // 题型文案在 bundle 里只有这三种（单/多选/判断），用文本匹配而不是哈希类名
  const TYPE_RE = /^(單選題|多选题|多選題|單選|多选|判断題|判斷題|判断题|填空題|填空|簡答題|简答)$/;
  /**
   * 题型标签（jss289）实测在 `.exam_question_box` 的**父级**里，
   * 所以作用域必须从题目容器 [id] 开始，而不是 box 内部。
   */
  function detectType(box) {
    const holder = box && box.closest ? box.closest('[id]') : null;
    const scopes = [holder, box, document].filter(Boolean);
    for (const sc of scopes) {
      const el = [...sc.querySelectorAll('div,span,label')].find(e =>
        e.children.length === 0 && TYPE_RE.test((e.textContent || '').trim()));
      if (el) return el.textContent.trim();
    }
    return '';
  }
  const isMulti = t => /多選|多选|复选|複選/.test(t || '');

  // 选项是否已选中：平台给选中的序号 span 换底色（实测 rgb(24,144,255)），未选中是透明
  function optionSelected(noEl) {
    try {
      const bg = getComputedStyle(noEl).backgroundColor;
      const on = bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
      if (on) return true;
      // 兜底：选中会多挂一个类
      return (noEl.className || '').toString().trim().split(/\s+/).length > 2;
    } catch (e) { return false; }
  }

  // 读当前题目（选择器来自 M1 侦察，容器 id 即 questionId）
  function readExamQuestion() {
    const box = document.querySelector('.exam_question_box');
    if (!box) return null;
    const holder = box.closest('[id]');
    const qid = holder ? holder.id : '';
    const stemEl = box.querySelector('.index-module__container--3OYVI');
    const stem = stemEl ? stemEl.textContent.trim() : '';
    const nos = [...box.querySelectorAll('.single_ption_no')];   // 三种题型共用这个类
    const opts = nos.map(n => {
      const t = n.parentElement.querySelector('.jss572') || n.parentElement.querySelector('div');
      return {
        key: n.textContent.trim(),
        text: t ? t.textContent.trim() : '',
        row: n.parentElement.parentElement,
        noEl: n,
        selected: optionSelected(n),
      };
    }).filter(o => o.text);
    if (!qid || !stem || !opts.length) return null;
    const type = detectType(holder || box) || '選擇題';
    return { qid, stem, opts, type, multi: isMulti(type) };
  }

  // 反作弊体检：无人监考才给建议
  function examGuard() {
    const c = EXAM.cfg || {};
    if (+c.invigilationLevel > 0) return '本场有监考（invigilationLevel>0），AI 助手已停用';
    if (c.faceImgUploaded && c.isNeedSignature) return '本场要求人脸/签名，AI 助手已停用';
    if (!LLM.apiKey) return '未配置 API Key';
    return '';
  }

  function ensureCard() {
    if (EXAM.card && document.body.contains(EXAM.card)) return EXAM.card;
    const d = document.createElement('div');
    d.id = 'zna-ai-card';
    Object.assign(d.style, {
      position: 'fixed', right: '10px', bottom: '10px', width: '272px',
      zIndex: 2147483647, background: 'rgba(18,18,22,.97)', color: '#eee',
      border: '1px solid #2a2a33', borderRadius: '10px', padding: '10px 12px',
      font: '12px -apple-system,Helvetica,Arial,sans-serif',
      boxShadow: '0 8px 28px rgba(0,0,0,.5)', display: 'none',
    });
    document.body.appendChild(d);
    EXAM.card = d;

    // ---- 可拖拽（标题栏），位置记忆 ----
    const savePos = () => {
      try { localStorage.setItem('zna.aipos', JSON.stringify({ l: d.style.left, t: d.style.top })); } catch (e) {}
    };
    const toFree = () => { d.style.right = 'auto'; d.style.bottom = 'auto'; };

    try {
      const pos = JSON.parse(localStorage.getItem('zna.aipos') || 'null');
      if (pos && pos.l) {
        toFree();
        const c = clampPos(parseFloat(pos.l) || 0, parseFloat(pos.t) || 0, d);
        d.style.left = c.l + 'px';
        d.style.top = c.t + 'px';
      }
    } catch (e) {}

    let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    d.addEventListener('mousedown', e => {
      if (!e.target.closest('#zna-ai-drag')) return;
      const r = d.getBoundingClientRect();
      dragging = true;
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      toFree();
      d.style.left = r.left + 'px';
      d.style.top = r.top + 'px';
      e.preventDefault();
    });
    document.addEventListener('mousemove', e => {
      if (!dragging) return;
      const c = clampPos(ox + e.clientX - sx, oy + e.clientY - sy, d);
      d.style.left = c.l + 'px';
      d.style.top = c.t + 'px';
    });
    document.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      savePos();
    });
    // 窗口变化后重新夹取
    window.addEventListener('resize', () => {
      if (!d.style.left) return;
      const c = clampPos(parseFloat(d.style.left) || 0, parseFloat(d.style.top) || 0, d);
      d.style.left = c.l + 'px';
      d.style.top = c.t + 'px';
      savePos();
    });

    return d;
  }

  function renderAdvice(q, state, advice, err) {
    const d = ensureCard();
    d.style.display = '';
    const conf = advice ? Math.round(advice.confidence * 100) : 0;
    const confColor = !advice ? '#8b8f96' : conf >= 60 ? '#4ade80' : conf >= 35 ? '#e0b341' : '#f87171';
    d.innerHTML = `
      <div id="zna-ai-drag" style="display:flex;justify-content:space-between;align-items:center;
        margin-bottom:6px;cursor:move;user-select:none">
        <b style="color:#4aa8ff">AI 答题建议 ⠿</b>
        <span id="zna-ai-x" style="cursor:pointer;color:#888;padding:0 2px">✕</span>
      </div>
      <div style="font-size:11px;color:#9aa0a6;margin-bottom:4px">${q.type || '選擇題'} · ${q.opts.length} 个选项${q.multi ? ' · 已选 ' + q.opts.filter(o => o.selected).length + ' 项' : ''}</div>
      <div style="font-size:12px;color:#ddd;line-height:1.45;max-height:52px;overflow:auto;margin-bottom:6px">${q.stem.slice(0, 90)}</div>
      ${state === 'loading' ? '<div style="color:#e0b341">查询中…</div>' : ''}
      ${state === 'error' ? `<div style="color:#f87171">${(err || '').slice(0, 90)}</div>` : ''}
      ${advice ? `
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
          <b style="font-size:16px;color:#e2004f">${advice.keys}</b>
          <span style="font-size:11px;color:${confColor}">置信 ${conf}%</span>
        </div>
        <div style="font-size:11px;color:#9aa0a6;line-height:1.4;margin-bottom:7px">${advice.why || '（无解析）'}</div>
        <button id="zna-ai-fill" style="width:100%;padding:6px 0;border-radius:6px;border:1px solid #3a3a44;
          background:#26262e;color:#eee;cursor:pointer;font-size:12px">${q.multi ? '补选' : '填入'} ${advice.keys}（不提交）</button>
      ` : ''}
      <div style="font-size:10px;color:#5f6368;margin-top:6px">仅建议 · 交卷请自行确认</div>`;

    d.querySelector('#zna-ai-x').onclick = () => { d.style.display = 'none'; };

    if (advice) {
      d.querySelector('#zna-ai-fill').onclick = () => {
        const r = applyAdvice(q, advice);
        if (!r.ok) { renderAdvice(q, 'error', null, r.reason); return; }
        log(r.picked.length
          ? `已${r.multi ? '补选' : '填入'} ${r.picked.join('')}（未提交）`
          : '目标项已处于选中状态，无需操作', 'ok');
      };
    }
  }

  // 把建议落到选项上（手动点按钮和自动模式共用）
  function applyAdvice(q, advice) {
    const cur = readExamQuestion();
    if (!cur || cur.qid !== q.qid) return { ok: false, reason: '题目已切换，请重新查询' };
    const picked = [];
    if (!cur.multi) {
      const t = cur.opts[advice.idxs[0] - 1];   // 单选/判断：平台会自动取消其它项
      if (t && t.row) { t.row.click(); picked.push(t.key); }
    } else {
      advice.idxs.forEach(i => {                 // 多选：只补选没选的，绝不撤销
        const t = cur.opts[i - 1];
        if (!t || !t.row) return;
        if (!optionSelected(t.noEl)) { t.row.click(); picked.push(t.key); }
      });
    }
    return { ok: true, picked, multi: cur.multi };
  }

  // 点「下一题」。注意：**永远不碰「交卷」**
  function examNext() {
    const el = [...document.querySelectorAll('div,span,button,a')].find(e =>
      e.children.length === 0 && /^(下一題|下一题)$/.test((e.textContent || '').trim()));
    if (!el) return false;
    const target = el.closest('button,a,[role="button"]') || el;   // 平台这里就是普通 div，别往上找父级
    const cls = ((target.className || '') + ' ' + (el.className || '')).toString();
    if (/disabled/i.test(cls)) return false;
    if (target.getAttribute('aria-disabled') === 'true') return false;
    try { if (getComputedStyle(target).pointerEvents === 'none') return false; } catch (e) {}
    target.click();
    return true;
  }

  const AUTO = { qid: '', count: 0, stopped: '' };

  function maybeAuto(q, advice) {
    if (!CFG.autoAnswer) return;
    if (AUTO.qid === q.qid) return;                       // 这题已经处理过
    if (advice.confidence < CFG.autoMinConf) {
      AUTO.stopped = q.qid;
      log(`自动答题暂停：置信 ${Math.round(advice.confidence * 100)}% < 阈值 ${Math.round(CFG.autoMinConf * 100)}%，等你确认`, 'bad');
      return;
    }
    const r = applyAdvice(q, advice);
    if (!r.ok) return;
    AUTO.qid = q.qid;
    AUTO.count++;
    log(`[自动 ${AUTO.count}] ${advice.keys} · 置信 ${Math.round(advice.confidence * 100)}%`, 'ok');
    setTimeout(() => {
      if (!CFG.autoAnswer) return;
      if (!examNext()) log('已是最后一题（或下一题不可用），请检查后自己交卷', 'ok');
    }, CFG.autoNextDelay || 1200);
  }

  async function scanExam() {
    if (EXAM.asking) return;
    const q = readExamQuestion();
    if (!q) return;
    if (EXAM.seen.has(q.qid)) {
      const hit = EXAM.seen.get(q.qid);
      renderAdvice(q, hit.state, hit.advice, hit.err);
      return;
    }
    const guard = examGuard();
    if (guard) {
      EXAM.seen.set(q.qid, { state: 'error', err: guard });
      renderAdvice(q, 'error', null, guard);
      return;
    }

    EXAM.asking = true;
    EXAM.seen.set(q.qid, { state: 'loading' });
    renderAdvice(q, 'loading');
    try {
      const advice = await askLLM(q);
      EXAM.seen.set(q.qid, { state: 'ok', advice });
      renderAdvice(q, 'ok', advice);
      log(`第 ${q.qid} 题 → 建议 ${advice.keys}（${Math.round(advice.confidence * 100)}%）`);
      maybeAuto(q, advice);
    } catch (e) {
      EXAM.seen.set(q.qid, { state: 'error', err: e.message });
      renderAdvice(q, 'error', null, e.message);
      log(`AI 失败：${e.message}`, 'bad');
    } finally {
      EXAM.asking = false;
    }
  }

  // 考试页才启动扫描
  setInterval(() => {
    const onExam = /examDetail|examPaper|examAnswer/.test(location.hash) || document.querySelector('.exam_question_box');
    if (!onExam) { if (EXAM.card) EXAM.card.style.display = 'none'; return; }
    scanExam();
  }, 1500);

  // ==================== 7c. 悬浮提示（? 图标） ====================
  let tipEl = null;
  let tipPinned = false;

  function ensureTip() {
    if (tipEl && document.body.contains(tipEl)) return tipEl;
    tipEl = document.createElement('div');
    tipEl.id = 'zna-tip';
    Object.assign(tipEl.style, {
      position: 'fixed', zIndex: 2147483647, width: '246px',
      background: 'rgba(26,26,32,.98)', color: '#d8dbe0',
      border: '1px solid #3a3a44', borderRadius: '8px',
      padding: '9px 11px', font: '11px/1.55 -apple-system,Helvetica,Arial,sans-serif',
      boxShadow: '0 10px 30px rgba(0,0,0,.55)', display: 'none',
      whiteSpace: 'normal', pointerEvents: 'auto',
    });
    document.body.appendChild(tipEl);
    return tipEl;
  }

  function showTip(anchor, html) {
    const t = ensureTip();
    t.innerHTML = html;
    t.style.display = 'block';
    const a = anchor.getBoundingClientRect();
    const w = t.offsetWidth || 246, h = t.offsetHeight || 120;
    let left = a.right + 10;
    if (left + w > window.innerWidth - 8) left = Math.max(8, a.left - w - 10);
    let top = a.top - 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 8);
    t.style.left = left + 'px';
    t.style.top = top + 'px';
  }
  function hideTip(force) {
    if (tipPinned && !force) return;
    if (tipEl) tipEl.style.display = 'none';
  }

  // 给某个 ? 图标挂上提示（浮层 + 点击可钉住）
  function attachTip(el, html) {
    if (!el) return;
    Object.assign(el.style, {
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      width: '14px', height: '14px', borderRadius: '50%',
      border: '1px solid #4a4a55', color: '#9aa0a6', fontSize: '10px',
      lineHeight: '1', cursor: 'help', userSelect: 'none', flex: '0 0 auto',
    });
    el.textContent = '?';
    el.addEventListener('mouseenter', () => showTip(el, html));
    el.addEventListener('mouseleave', () => { if (!tipPinned) hideTip(); });
    el.addEventListener('click', e => {
      e.stopPropagation();
      tipPinned = !tipPinned;
      if (tipPinned) showTip(el, html); else hideTip(true);
    });
  }

  // ==================== 8. 面板 ====================
  let panel, statusEl, logEl, cntEl, modeEl, kindEl, rateEl, batchEl, allEl, etaEl, audibleEl;
  let launcher = null;

  // 把坐标夹进可视区（面板宽 236、标题栏高约 34）
  function clampPos(left, top, el) {
    const node = el || panel;
    const W = node ? (node.offsetWidth || 236) : 236;
    // 高度取实际值（卡片比主面板高）；初次未渲染时退回 40 保证标题栏可见
    const H = node ? (node.offsetHeight || 40) : 40;
    const maxL = Math.max(0, window.innerWidth - W - 8);
    const maxT = Math.max(0, window.innerHeight - H);
    return {
      l: Math.min(Math.max(0, left), maxL),
      t: Math.min(Math.max(0, top), maxT),
    };
  }

  // 点了 ✕ 之后留个球，随时点回来（原来是直接销毁节点，只能刷新页面）
  function showLauncher() {
    if (launcher) { launcher.style.display = 'flex'; return; }
    launcher = document.createElement('div');
    launcher.id = 'zna-launcher';
    launcher.textContent = '知';
    launcher.title = '打开知鸟自动刷课面板';
    Object.assign(launcher.style, {
      position: 'fixed', right: '14px', bottom: '14px', zIndex: 2147483647,
      width: '34px', height: '34px', borderRadius: '50%',
      background: 'rgba(226,0,79,.92)', color: '#fff',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      cursor: 'pointer', userSelect: 'none',
      font: '700 14px -apple-system,Helvetica,Arial,sans-serif',
      boxShadow: '0 4px 14px rgba(0,0,0,.45)',
    });
    launcher.onclick = () => {
      launcher.style.display = 'none';
      if (panel) { panel.style.display = ''; renderPanel(); }
      else buildPanel();
    };
    document.body.appendChild(launcher);
  }
  let liveRate, liveRateVal, parallelEl, parallelismEl;
  let aiToggleEl, aiSetEl, aiStateEl, aiSetOpen = false;
  let autoAnsEl, autoConfEl;   // AI 配置区默认折叠
  let llmUrlEl, llmKeyEl, llmModelEl, llmTestBtn, llmStEl, llmPasteBtn;
  let btnMain, progWrap, progBar, progTxt, setBox, setToggle, modeTxt;
  let setOpen = true;          // 设置区是否展开

  function log(msg, cls) {
    logx(msg);
    if (!logEl) return;
    const d = document.createElement('div');
    d.textContent = msg;
    d.style.cssText = `padding:1px 0;color:${{ ok: '#4ade80', bad: '#f87171' }[cls] || '#9aa0a6'}`;
    logEl.prepend(d);
    while (logEl.children.length > 6) logEl.lastChild.remove();
  }
  const setStatus = t => { if (statusEl) statusEl.textContent = t; };

  const KIND_TXT = { map: '学习地图', class: '培训班', classlist: '培训班列表', mycourse: '我的课程' };

  // 改倍速：立即落到当前 video 上，不等下一轮巡检
  function setRate(r) {
    CFG.rate = Math.min(3, Math.max(1, +r || 1));
    saveCfg();
    const v = getVideo();
    if (v && running && CFG.mode === 'slow') {
      try { v.playbackRate = CFG.rate; } catch (e) {}
    }
    if (rateEl) rateEl.value = CFG.rate;
    renderPanel();
  }

  // 运行中每秒刷新"剩余/已用/进度条"。
  // 之前这些只在 renderPanel() 里更新，而 renderPanel 一节课才调一次，
  // 所以计时永远停在 0秒。
  function refreshLiveUI() {
    if (!panel || !running) return;
    const ela = dur((Date.now() - RUN.start) / 1000);
    const left = Math.max(0, RUN.total - RUN.done);
    if (cntEl) cntEl.textContent = left
      ? `${left} 节剩余（共 ${RUN.total} 节）`
      : `收尾中（共 ${RUN.total} 节）`;
    if (etaEl) etaEl.textContent = left
      ? `剩余 ${left} 节 · 已用 ${ela}`
      : `收尾中 · 已用 ${ela}`;
    if (progWrap && RUN.total > 0) {
      progWrap.style.display = '';
      progBar.style.width = Math.min(100, RUN.done / RUN.total * 100) + '%';
      progTxt.textContent = `${RUN.done} / ${RUN.total}`;
    }
  }

  function renderPanel() {
    if (!panel) return;
    const k = currentKind();
    const st = stats();

    if (kindEl) kindEl.textContent = KIND_TXT[k] || '—';
    if (modeTxt) modeTxt.textContent = CFG.mode === 'fast' ? '快刷' : `慢刷 ${CFG.rate}x`;

    // 计数：统一按「节」
    if (cntEl) {
      if (running && RUN.total) {
        cntEl.textContent = `${Math.max(0, RUN.total - RUN.done)} 节剩余（共 ${RUN.total} 节）`;
      } else {
        cntEl.textContent = st.n ? `${st.n} 节待处理`
          : (st.total ? '本批无可处理项' : '等待数据…');
      }
    }

    // 耗时预测：当前模式在前
    if (etaEl) {
      const fast = `快刷 ≈ ${dur(Math.max(st.n, 1) * CFG.fastPer)}`;
      const slow = st.sumMin > 0 ? `慢刷 ${CFG.rate}x ≈ ${dur(st.sumMin * 60 / CFG.rate)}` : '慢刷 片长未知';
      let line = CFG.mode === 'fast' ? `${fast} · ${slow}` : `${slow} · ${fast}`;
      if (running) line = estText();
      etaEl.textContent = st.n || running ? line : '';
    }

    // 进度条
    if (progWrap) {
      const show = running && RUN.total > 0;
      progWrap.style.display = show ? '' : 'none';
      if (show) {
        progBar.style.width = Math.min(100, RUN.done / RUN.total * 100) + '%';
        progTxt.textContent = `${RUN.done} / ${RUN.total}`;
      }
    }

    // 主按钮：一个按钮干两件事
    if (btnMain) {
      btnMain.textContent = running ? '⏹  停止' : `▶  开始刷课${st.n ? '（' + st.n + ' 节）' : ''}`;
      btnMain.style.background = running ? '#3a3a44' : '#e2004f';
      btnMain.style.borderColor = running ? '#555' : '#e2004f';
    }

    // 并行状态：有其它标签在跑就显示出来
    if (CFG.parallel && cntEl) {
      const used = slotCount();
      // 只有"正在运行但没抢到槽位"才算排队中；空闲时不该显示
      const queued = running && !slotHeldByMe();
      cntEl.textContent += ` · 并行 ${used}/${slotLimit()}${queued ? '（排队中）' : ''}`;
    }

    // 运行中的实时倍速（只有慢刷才有意义）
    if (liveRate) {
      const show = running && CFG.mode === 'slow';
      liveRate.style.display = show ? 'flex' : 'none';
      if (liveRateVal) liveRateVal.textContent = CFG.rate + 'x';   // 始终同步，避免残留旧值
    }

    // 设置区：运行中自动收起
    if (setBox) setBox.style.display = (setOpen && !running) ? '' : 'none';
    if (setToggle) {
      setToggle.style.display = running ? 'none' : '';
      setToggle.textContent = (setOpen ? '▾' : '▸') + ' 设置';
    }

    if (modeEl) modeEl.querySelectorAll('button').forEach(b => {
      const on = b.dataset.m === CFG.mode;
      b.style.background = on ? '#e2004f' : '#26262e';
      b.style.borderColor = on ? '#e2004f' : '#3a3a44';
    });
    if (rateEl) { rateEl.disabled = CFG.mode === 'fast'; rateEl.style.opacity = CFG.mode === 'fast' ? .45 : 1; }
    if (batchEl) { batchEl.disabled = CFG.all; batchEl.style.opacity = CFG.all ? .4 : 1; }
    if (allEl) allEl.checked = CFG.all;
    if (audibleEl) audibleEl.checked = CFG.keepAudible;
    if (parallelEl) parallelEl.checked = CFG.parallel;

    // AI 配置区：默认折叠，标题里显示是否已配置
    if (aiSetEl) aiSetEl.style.display = aiSetOpen ? '' : 'none';
    if (aiToggleEl) aiToggleEl.firstChild.textContent = (aiSetOpen ? '▾ ' : '▸ ') + 'AI 答题配置 · ';
    if (autoAnsEl) autoAnsEl.checked = CFG.autoAnswer;
    if (autoConfEl) {
      autoConfEl.value = CFG.autoMinConf;
      autoConfEl.disabled = !CFG.autoAnswer;
      autoConfEl.style.opacity = CFG.autoAnswer ? 1 : .4;
    }
    if (aiStateEl) {
      const ready = !!(LLM.apiKey && LLM.baseURL);
      aiStateEl.textContent = (ready ? `已配置（${LLM.model || '默认模型'}）` : '未配置')
        + (CFG.autoAnswer ? ' · 自动答题' : '');
      aiStateEl.style.color = ready ? '#4ade80' : '#e0b341';
    }
    if (parallelismEl) {
      parallelismEl.value = CFG.parallelism;
      parallelismEl.disabled = !CFG.parallel;
      parallelismEl.style.opacity = CFG.parallel ? 1 : .4;
    }
  }

  function buildPanel() {
    if (panel || !document.body) return;
    if (launcher) launcher.style.display = 'none';
    panel = document.createElement('div');
    panel.id = 'zna-panel';
    panel.innerHTML = `
      <div style="display:flex;align-items:center;margin-bottom:8px">
        <b id="zna-drag" style="color:#fff;font-size:13px;cursor:move;flex:1">知鸟自动刷课 ⠿</b>
        <span id="zna-min" style="cursor:pointer;color:#888;padding:0 6px">─</span>
        <span id="zna-x" style="cursor:pointer;color:#888">✕</span>
      </div>

      <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:3px">
        <span style="color:#9aa0a6">入口 <b id="zna-kind" style="color:#e2004f">—</b></span>
        <span id="zna-modetxt" style="color:#9aa0a6">—</span>
      </div>

      <div id="zna-cnt" style="font-size:12px;color:#eee;margin-bottom:2px">等待数据…</div>
      <div id="zna-eta" style="font-size:11px;color:#e0b341;margin-bottom:6px"></div>

      <div id="zna-progwrap" style="display:none;margin-bottom:6px">
        <div style="height:5px;background:#2a2a33;border-radius:3px;overflow:hidden">
          <div id="zna-progbar" style="height:100%;width:0;background:#e2004f;transition:width .3s"></div>
        </div>
        <div id="zna-progtxt" style="font-size:10px;color:#8b8f96;margin-top:3px"></div>
      </div>

      <div id="zna-liverate" style="display:none;align-items:center;gap:6px;margin-bottom:6px">
        <span style="font-size:11px;color:#9aa0a6">倍速</span>
        <button id="zna-rdown" style="padding:1px 9px;font-size:13px;line-height:1.2">−</button>
        <b id="zna-rval" style="color:#e0b341;min-width:38px;text-align:center;font-size:12px">1.25x</b>
        <button id="zna-rup" style="padding:1px 9px;font-size:13px;line-height:1.2">+</button>
        <span style="font-size:10px;color:#5f6368">实时生效</span>
      </div>

      <div id="zna-st" style="font-size:11px;color:#4aa8ff;margin-bottom:7px;min-height:13px"></div>

      <button id="zna-main" style="width:100%;padding:9px 0;border-radius:7px;border:1px solid #e2004f;
        background:#e2004f;color:#fff;font-size:14px;font-weight:700;cursor:pointer;
        letter-spacing:.5px">▶  开始刷课</button>

      <div id="zna-settoggle" style="font-size:11px;color:#8b8f96;cursor:pointer;
        margin:8px 0 5px;user-select:none">▾ 设置</div>

      <div id="zna-set">
        <div style="display:flex;gap:5px;margin-bottom:5px;align-items:center">
          <span style="font-size:11px;color:#9aa0a6;width:28px">模式</span>
          <span id="zna-mode" style="display:flex;gap:4px;flex:1">
            <button data-m="fast" style="flex:1">快刷</button>
            <button data-m="slow" style="flex:1">慢刷</button>
          </span>
        </div>
        <div style="display:flex;gap:5px;margin-bottom:5px;align-items:center">
          <span style="font-size:11px;color:#9aa0a6;width:28px">倍速</span>
          <input id="zna-rate" type="number" min="1" max="2" step="0.25" value="${CFG.rate}"
            style="width:46px;background:#1b1b21;border:1px solid #3a3a44;color:#eee;border-radius:4px;padding:2px 4px;font-size:11px">
          <span style="font-size:11px;color:#9aa0a6">x（仅慢刷）</span>
        </div>
        <div style="display:flex;gap:5px;align-items:center">
          <span style="font-size:11px;color:#9aa0a6;width:28px">每批</span>
          <input id="zna-batch" type="number" min="1" max="999" value="${CFG.batch}"
            style="width:46px;background:#1b1b21;border:1px solid #3a3a44;color:#eee;border-radius:4px;padding:2px 4px;font-size:11px">
          <span style="font-size:11px;color:#9aa0a6">节</span>
          <label style="display:flex;align-items:center;gap:3px;font-size:11px;color:#eee;
            cursor:pointer;margin-left:auto;border:1px solid #3a3a44;border-radius:5px;padding:2px 7px">
            <input id="zna-all" type="checkbox" style="margin:0;accent-color:#e2004f" ${CFG.all ? 'checked' : ''}> 全部
          </label>
        </div>
        <div style="display:flex;gap:5px;margin-top:5px;align-items:center">
          <span style="font-size:11px;color:#9aa0a6;width:28px">并行</span>
          <label style="display:flex;align-items:center;gap:3px;font-size:11px;color:#eee;cursor:pointer">
            <input id="zna-parallel" type="checkbox" style="margin:0;accent-color:#e2004f" ${CFG.parallel ? 'checked' : ''}>
            多标签分工
          </label>
          <span style="font-size:11px;color:#9aa0a6">并行度</span>
          <input id="zna-parallelism" type="number" min="1" max="9" value="${CFG.parallelism}"
            style="width:38px;background:#1b1b21;border:1px solid #3a3a44;color:#eee;border-radius:4px;padding:2px 4px;font-size:11px">
          <span id="zna-help-parallel"></span>
        </div>
        <div style="display:flex;gap:5px;margin-top:5px;align-items:center">
          <span style="font-size:11px;color:#9aa0a6;width:28px">后台</span>
          <label style="display:flex;align-items:center;gap:3px;font-size:11px;color:#eee;cursor:pointer">
            <input id="zna-audible" type="checkbox" style="margin:0;accent-color:#e2004f" ${CFG.keepAudible ? 'checked' : ''}>
            保活有声
          </label>
          <span id="zna-help-audible"></span>
        </div>
        <div style="font-size:10px;color:#5f6368;line-height:1.45;margin-top:4px">
          长任务请关闭浏览器的「睡眠标签页 / 内存节省 / 标签页卸载」，否则后台会被冻结。
          <span id="zna-hint" style="color:#e0b341;cursor:pointer;text-decoration:underline">怎么关？</span>
        </div>
        <div id="zna-hintbox" style="display:none;font-size:10px;color:#9aa0a6;line-height:1.5;
          background:#1b1b21;border:1px solid #2a2a33;border-radius:5px;padding:6px;margin-top:4px">
          <b style="color:#eee">Edge</b>：设置 → 系统和性能 → 关闭「使用睡眠标签页节省资源」，效率模式选「从不」<br>
          <b style="color:#eee">Chrome</b>：设置 → 性能 → 关闭「内存节省程序」，节能模式选「从不」<br>
          <b style="color:#eee">Firefox</b>：设置 → 常规 → 取消「卸载不常用的标签页」<br>
          <b style="color:#eee">Safari</b>：设置 → 标签页 → 自动关闭标签页选「从不」<br>
          <b style="color:#eee">Windows</b>：电源选项里把「使用电池时空闲后关闭硬盘/休眠」设为从不<br>
          <b style="color:#eee">macOS</b>：系统设置 → 锁定屏幕 → 关闭显示器后不进入睡眠 / 或终端跑 <code>caffeinate -dims</code>
        </div>
        <div style="margin-top:8px;border-top:1px solid #2a2a33;padding-top:7px">
          <div id="zna-ai-toggle" style="font-size:11px;color:#8b8f96;cursor:pointer;user-select:none">
            ▸ AI 答题配置 · <span id="zna-ai-state">未配置</span>
          </div>
          <div id="zna-ai-set" style="display:none;margin-top:6px">
          <input id="zna-llm-url" placeholder="接口地址" style="width:100%;box-sizing:border-box;margin-bottom:4px;
            background:#1b1b21;border:1px solid #3a3a44;color:#eee;border-radius:4px;padding:3px 5px;font-size:11px">
          <div style="display:flex;gap:4px;margin-bottom:4px">
            <input id="zna-llm-key" type="password" placeholder="API Key（存本机）" style="flex:1;min-width:0;box-sizing:border-box;
              background:#1b1b21;border:1px solid #3a3a44;color:#eee;border-radius:4px;padding:3px 5px;font-size:11px">
            <button id="zna-llm-paste" title="从系统剪贴板读取（粘贴被禁用时的后路）" style="flex:0 0 auto;padding:3px 7px">读剪贴板</button>
          </div>
          <input id="zna-llm-model" placeholder="模型名" style="width:100%;box-sizing:border-box;margin-bottom:4px;
            background:#1b1b21;border:1px solid #3a3a44;color:#eee;border-radius:4px;padding:3px 5px;font-size:11px">
          <button id="zna-llm-test" style="width:100%">测试连接</button>

          <div style="display:flex;gap:5px;margin-top:7px;align-items:center">
            <label style="display:flex;align-items:center;gap:4px;font-size:11px;color:#eee;cursor:pointer">
              <input id="zna-autoans" type="checkbox" style="margin:0;accent-color:#e2004f" ${CFG.autoAnswer ? 'checked' : ''}>
              自动答题（自动填入 + 下一题）
            </label>
          </div>
          <div style="display:flex;gap:5px;margin-top:4px;align-items:center">
            <span style="font-size:11px;color:#9aa0a6">置信阈值</span>
            <input id="zna-autoconf" type="number" min="0" max="1" step="0.05" value="${CFG.autoMinConf}"
              style="width:54px;background:#1b1b21;border:1px solid #3a3a44;color:#eee;border-radius:4px;padding:2px 4px;font-size:11px">
            <span style="font-size:10px;color:#5f6368">低于此值停下等你</span>
          </div>
          <div style="font-size:10px;color:#f87171;line-height:1.4;margin-top:4px">
            自动答题不会点「交卷」，答完请自己检查并提交。
          </div>
          <div id="zna-llm-st" style="font-size:10px;color:#8b8f96;margin-top:4px;line-height:1.4"></div>
          </div>
        </div>

        <button id="zna-refetch" style="width:100%;margin-top:7px">刷新页面重载数据</button>
      </div>

      <div id="zna-log" style="font-size:10px;line-height:1.5;max-height:96px;overflow:auto;
        border-top:1px solid #2a2a33;margin-top:7px;padding-top:5px"></div>`;

    Object.assign(panel.style, {
      position: 'fixed', top: '90px', left: '10px', zIndex: 2147483647, width: '236px',
      padding: '11px 12px', borderRadius: '10px', background: 'rgba(18,18,22,.96)',
      color: '#eee', font: '12px -apple-system,Helvetica,Arial,sans-serif',
      boxShadow: '0 8px 28px rgba(0,0,0,.5)', border: '1px solid #2a2a33',
    });
    panel.querySelectorAll('button:not(#zna-main)').forEach(b => Object.assign(b.style, {
      padding: '5px 8px', borderRadius: '5px', border: '1px solid #3a3a44',
      background: '#26262e', color: '#eee', cursor: 'pointer', fontSize: '11px',
    }));
    document.body.appendChild(panel);

    statusEl = panel.querySelector('#zna-st');
    logEl = panel.querySelector('#zna-log');
    cntEl = panel.querySelector('#zna-cnt');
    modeEl = panel.querySelector('#zna-mode');
    kindEl = panel.querySelector('#zna-kind');
    rateEl = panel.querySelector('#zna-rate');
    batchEl = panel.querySelector('#zna-batch');
    allEl = panel.querySelector('#zna-all');
    audibleEl = panel.querySelector('#zna-audible');
    parallelEl = panel.querySelector('#zna-parallel');
    parallelismEl = panel.querySelector('#zna-parallelism');
    attachTip(panel.querySelector('#zna-help-parallel'), `
      <b style="color:#e2004f">并行刷课四步</b><br>
      1. 同一浏览器下开 N 个标签，都打开<b>同一个班</b><br>
      2. 任一标签勾上「多标签分工」，<b>其它标签刷新即同步</b><br>
      3. 「并行度」= 同时最多几个标签在跑（1–9）<br>
      4. 每个标签都点「开始刷课」，自动分工<br><br>
      面板显示 <code style="color:#e0b341">并行 2/3</code> 是「占用 / 上限」，
      排队中的标签显示 <code style="color:#e0b341">并行 0/2（排队中）</code>。<br><br>
      <span style="color:#f87171">注意</span>：无痕窗口 / 别的浏览器是独立 profile，
      <b>不共享</b>状态，两边会重复刷同一批课。
    `);
    attachTip(panel.querySelector('#zna-help-audible'), `
      <b style="color:#e2004f">保活有声</b><br>
      勾上后不再静音（音量压到 <code>0.01</code>）。<br><br>
      浏览器对「静音的后台页」会做更狠的计时器节流，
      留一点音频输出能让长任务更稳。<br><br>
      <span style="color:#9aa0a6">代价：会有轻微声音。快刷（十几秒一节）没必要开。</span>
    `);

    aiToggleEl = panel.querySelector('#zna-ai-toggle');
    aiSetEl = panel.querySelector('#zna-ai-set');
    aiStateEl = panel.querySelector('#zna-ai-state');
    aiToggleEl.onclick = () => { aiSetOpen = !aiSetOpen; renderPanel(); };

    llmUrlEl = panel.querySelector('#zna-llm-url');
    llmKeyEl = panel.querySelector('#zna-llm-key');
    llmModelEl = panel.querySelector('#zna-llm-model');
    llmTestBtn = panel.querySelector('#zna-llm-test');
    autoAnsEl = panel.querySelector('#zna-autoans');
    autoConfEl = panel.querySelector('#zna-autoconf');
    autoAnsEl.onchange = () => {
      CFG.autoAnswer = autoAnsEl.checked; saveCfg(); renderPanel();
      if (CFG.autoAnswer) {
        AUTO.qid = ''; AUTO.stopped = '';
        log('自动答题已开：自动填入 + 自动下一题（永不交卷）', 'ok');
      } else {
        log('自动答题已关');
      }
    };
    autoConfEl.onchange = () => {
      CFG.autoMinConf = Math.min(1, Math.max(0, +autoConfEl.value || 0));
      autoConfEl.value = CFG.autoMinConf;
      saveCfg(); renderPanel();
    };
    llmPasteBtn = panel.querySelector('#zna-llm-paste');
    llmStEl = panel.querySelector('#zna-llm-st');
    llmUrlEl.value = LLM.baseURL;
    llmKeyEl.value = LLM.apiKey ? '••••••••' : '';
    llmModelEl.value = LLM.model;
    // 粘贴被禁用时的后路：直接读系统剪贴板
    llmPasteBtn.onclick = async () => {
      try {
        const nav = W.navigator;
        const txt = ((await nav.clipboard.readText()) || '').trim();
        if (!txt) { llmStEl.textContent = '剪贴板是空的'; llmStEl.style.color = '#e0b341'; return; }
        LLM.apiKey = txt;
        saveLLM();
        llmKeyEl.value = '••••••••';
        llmStEl.textContent = `已从剪贴板导入 Key（${txt.length} 字符）`;
        llmStEl.style.color = '#4ade80';
      } catch (e) {
        llmStEl.textContent = '读取被拒绝：请换到非考试页填 Key';
        llmStEl.style.color = '#f87171';
      }
    };

    llmUrlEl.onchange = () => { LLM.baseURL = llmUrlEl.value.trim() || LLM.baseURL; saveLLM(); };
    llmKeyEl.onchange = () => {
      const v = llmKeyEl.value.trim();
      if (v && !/^•+$/.test(v)) { LLM.apiKey = v; saveLLM(); }
    };
    llmModelEl.onchange = () => { LLM.model = llmModelEl.value.trim() || LLM.model; saveLLM(); };
    llmTestBtn.onclick = async () => {
      llmStEl.textContent = '测试中…';
      llmStEl.style.color = '#e0b341';
      if (!LLM.apiKey) { llmStEl.textContent = '请先填 API Key'; llmStEl.style.color = '#f87171'; return; }
      try {
        const t0 = Date.now();
        const url = LLM.baseURL.replace(/\/+$/, '') + '/chat/completions';
        const r = await httpPost(url, {
          'Content-Type': 'application/json', 'Authorization': 'Bearer ' + LLM.apiKey,
        }, JSON.stringify({
          model: LLM.model, max_tokens: 8, temperature: 0,
          messages: [{ role: 'user', content: '回复 ok' }],
        }), 15000);
        if (r.status >= 200 && r.status < 300) {
          llmStEl.textContent = `连接成功 · ${Date.now() - t0}ms`;
          llmStEl.style.color = '#4ade80';
        } else {
          llmStEl.textContent = `失败 HTTP ${r.status}：${String(r.text).slice(0, 60)}`;
          llmStEl.style.color = '#f87171';
        }
      } catch (e) {
        llmStEl.textContent = '失败：' + e.message;
        llmStEl.style.color = '#f87171';
      }
    };

    liveRate = panel.querySelector('#zna-liverate');
    liveRateVal = panel.querySelector('#zna-rval');

    const RATE_STEPS = [1, 1.25, 1.5, 1.75, 2];
    const stepRate = dir => {
      const i = RATE_STEPS.findIndex(r => Math.abs(r - CFG.rate) < 0.01);
      const idx = i < 0 ? 1 : Math.min(RATE_STEPS.length - 1, Math.max(0, i + dir));
      setRate(RATE_STEPS[idx]);
    };
    panel.querySelector('#zna-rdown').onclick = () => stepRate(-1);
    panel.querySelector('#zna-rup').onclick = () => stepRate(1);
    etaEl = panel.querySelector('#zna-eta');
    btnMain = panel.querySelector('#zna-main');
    progWrap = panel.querySelector('#zna-progwrap');
    progBar = panel.querySelector('#zna-progbar');
    progTxt = panel.querySelector('#zna-progtxt');
    setBox = panel.querySelector('#zna-set');
    setToggle = panel.querySelector('#zna-settoggle');
    modeTxt = panel.querySelector('#zna-modetxt');

    // 主按钮：空闲=开始，运行中=停止
    btnMain.onclick = () => { running ? (stopFlag = true, leaseRelease(RUN.curId), slotRelease(), log('正在停止…')) : run(); };
    setToggle.onclick = () => { setOpen = !setOpen; renderPanel(); };
    panel.querySelector('#zna-x').onclick = () => { panel.style.display = 'none'; showLauncher(); };
    panel.querySelector('#zna-refetch').onclick = () => location.reload();

    modeEl.onclick = e => {
      const m = e.target.closest('button')?.dataset.m;
      if (!m) return;
      CFG.mode = m; saveCfg(); renderPanel();
    };
    batchEl.onchange = e => { CFG.batch = Math.max(1, +e.target.value || 1); saveCfg(); renderPanel(); };
    allEl.onchange = () => { CFG.all = allEl.checked; saveCfg(); renderPanel(); };
    const hintBtn = panel.querySelector('#zna-hint');
    if (hintBtn) hintBtn.onclick = () => {
      const hb = panel.querySelector('#zna-hintbox');
      hb.style.display = hb.style.display === 'none' ? '' : 'none';
    };

    parallelEl.onchange = () => {
      CFG.parallel = parallelEl.checked; saveCfg(); renderPanel();
      if (!CFG.parallel) { slotRelease(); log('并行已关'); }
      else log(`并行已开 · 并行度 ${slotLimit()}（多标签会各自领不同的课）`);
    };
    parallelismEl.onchange = () => {
      CFG.parallelism = Math.max(1, Math.min(9, +parallelismEl.value || 2));
      parallelismEl.value = CFG.parallelism;
      saveCfg(); renderPanel();
      log(`并行度设为 ${CFG.parallelism}`);
    };
    audibleEl.onchange = () => {
      CFG.keepAudible = audibleEl.checked; saveCfg();
      const v = getVideo(); if (v) applyAudible(v);
      renderPanel();
    };
    rateEl.onchange = e => setRate(+e.target.value);

    // 拖拽
    try {
      const pos = JSON.parse(localStorage.getItem('zna.pos') || 'null');
      if (pos) {
        const c = clampPos(parseFloat(pos.l) || 0, parseFloat(pos.t) || 0);
        panel.style.left = c.l + 'px';
        panel.style.top = c.t + 'px';
      }
    } catch (e) {}
    (function draggable() {
      const h = panel.querySelector('#zna-drag');
      let sx = 0, sy = 0, ox = 0, oy = 0, on = false;
      h.addEventListener('mousedown', e => {
        on = true;
        const r = panel.getBoundingClientRect();
        sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
        panel.style.left = r.left + 'px'; panel.style.top = r.top + 'px';
        e.preventDefault();
      });
      document.addEventListener('mousemove', e => {
        if (!on) return;
        const c = clampPos(ox + e.clientX - sx, oy + e.clientY - sy);
        panel.style.left = c.l + 'px';
        panel.style.top = c.t + 'px';
      });
      document.addEventListener('mouseup', () => {
        if (!on) return;
        on = false;
        try { localStorage.setItem('zna.pos', JSON.stringify({ l: panel.style.left, t: panel.style.top })); } catch (e) {}
      });
    })();

    // 折叠（只留标题栏）
    let mini = false;
    panel.querySelector('#zna-min').onclick = () => {
      mini = !mini;
      [...panel.children].forEach((c, i) => { if (i > 0) c.style.display = mini ? 'none' : ''; });
      panel.style.width = mini ? '150px' : '236px';
      panel.querySelector('#zna-min').textContent = mini ? '▢' : '─';
      if (!mini) renderPanel();
    };

    // 自愈：万一还是落在可视区外（异常坐标 / 缩放变化），强制归位
    requestAnimationFrame(() => {
      const r = panel.getBoundingClientRect();
      const outside = r.right < 30 || r.bottom < 30 ||
                      r.left > innerWidth - 30 || r.top > innerHeight - 30 ||
                      r.width === 0 || r.height === 0;
      if (outside) {
        panel.style.left = '10px';
        panel.style.top = '90px';
        try { localStorage.removeItem('zna.pos'); } catch (e) {}
      }
    });

    renderPanel();
    const kk = currentKind();
    log(`入口：${KIND_TXT[kk] || '请打开培训班 / 培训班列表 / 我的课程 / 学习地图'}`);
  }

  // ==================== 启动 ====================
  if (document.body) buildPanel();
  else document.addEventListener('DOMContentLoaded', buildPanel, { once: true });
  window.addEventListener('hashchange', () => { renderPanel(); });

  // 窗口缩放/换屏幕后把面板拉回可视区（否则就"看不见了"）
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!panel || panel.style.display === 'none') return;
      const c = clampPos(parseFloat(panel.style.left) || 0, parseFloat(panel.style.top) || 0);
      panel.style.left = c.l + 'px';
      panel.style.top = c.t + 'px';
      try { localStorage.setItem('zna.pos', JSON.stringify({ l: c.l + 'px', t: c.t + 'px' })); } catch (e) {}
    }, 200);
  });

  W.__ZNA__ = {
    get classes() { return CLASSES; },
    get mycourses() { return MYCOURSES; },
    get courses() { return COURSES; },
    get maps() { return MAPS; },
    get gates() { return GATES; },
    get tasks() { return TASKS; },
    get lastReport() { return lastReport; },
    get running() { return running; },
    run, stop: () => { stopFlag = true; },
    setMode: m => { CFG.mode = m; saveCfg(); renderPanel(); },
    cfg: CFG,
    llm: LLM,          // 调试/外部配置用
    exam: EXAM,
  };
})();
