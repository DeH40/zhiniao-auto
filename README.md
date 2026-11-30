# 知鸟自动刷课 (ZhiNiao Auto)

一个 Tampermonkey / Violentmonkey 用户脚本，用于自动化完成 **知鸟（zhi-niao.com）** 学习平台的学习任务。

[![Install with Tampermonkey](https://img.shields.io/badge/安装-Tampermonkey-ff6b6b?style=for-the-badge&logo=tampermonkey&logoColor=white)](https://raw.githubusercontent.com/DeH40/zhiniao-auto/main/zhiniao-auto.user.js)

**点上面的按钮即可一键安装**（需先装好 Tampermonkey）。脚本内置 `@updateURL`，以后我更新版本，你那边会自动提示升级。

支持三类入口 × 两种模式，默认**全部刷完**。

```
                 快刷 (fast)              慢刷 (slow)
培训班       跳片尾 → 秒过            后台正常播放
学习地图     跳片尾 → 秒过            后台正常播放
```

---

## 功能

- **四入口**（自动识别当前页面）
  - **我的培训班**：`#/home/myTrainingClass` —— 一次跑完所有「进行中」的培训班
  - **培训班**：`#/home/myTrainingCourseList/{classId}`
  - **我的课程**：`#/home/myCourse`
  - **学习地图**：`#/home/studyMapList` → `#/home/studyDetail/{studymapId}`
- **耗时预测**：面板实时显示「快刷 ≈ X · 慢刷 Nx ≈ Y」，执行中显示已用时间与进度
- **慢刷可实时调倍速**：运行中出现 `倍速 − 1.25x +` 控件，点了立刻生效，不用停再开
- **双模式**
  - **快刷**：把 `currentTime` 直接设到片尾前 2 秒，播完即上报，约 10 秒/节
  - **慢刷**：静音正常播放（可调 1.0–2.0x），挂到后台也能继续，时间戳自然
- **自动下一节**：一节播完自动跳下一节 / 下一个地图任务
- **默认全刷**，也可勾掉「全部」按批限量
- 自动处理平台的干扰弹窗（`请始终保持课程窗口最大化`、`播放倍速异常` 等）
- **后台播放保活**：切标签页/最小化后照常播放计时，详见下节
- **播放看门狗**：运行中每秒检查，视频被暂停/倍速被改就立刻拉回来（`play()` 被自动播放策略拦下时退而点播放按钮）
- 干扰弹窗用 CSS `!important` 隐藏，压得住 MUI 的重渲染（行内样式会被框架重写掉）
- 拦截强制全屏 API
- **多标签并行**：开多个标签 + 设「并行度」，各标签自动领不同的课，超出上限排队（见「多标签并行」）
- **跳过已完成**：开跑前对齐服务端状态；进课后见「已學」徽章或服务端进度已到片尾，直接跳过（约 2 秒）
- **冻结看门狗**：主线程卡顿 >15 秒就报警，提示关闭浏览器「睡眠标签页 / 内存节省 / 标签页卸载」
- **AI 答题助手（考试）**：抓题 → 调模型 → 给建议答案 + 解析，`[填入]` 需要你点，**永不自动交卷**（见 [ROADMAP-v4.md](ROADMAP-v4.md)）
- 面板可拖拽、可折叠、位置记忆；AI 配置区独立折叠，默认收起

---

## 安装

**方式一（推荐）**：装好 [Tampermonkey](https://www.tampermonkey.net/) 后，直接点顶部徽章或打开

```
https://raw.githubusercontent.com/DeH40/zhiniao-auto/main/zhiniao-auto.user.js
```

Tampermonkey 会自动弹出安装页，点「安装」即可。脚本内置 `@updateURL`，以后更新自动提示。

**方式二**：新建脚本，把 `zhiniao-auto.user.js` 全部内容粘贴进去，保存。

装好后打开培训班 / 培训班列表 / 学习地图页面，左上角出现控制面板。

不想装管理器的话，也可以 `F12` → Console 直接粘贴运行（需刷新一次页面让 XHR 钩子生效）。

---

## 使用

面板从上到下：

```
知鸟自动刷课 ⠿                      ─ ✕
入口 培训班列表                        慢刷 1.25x
87 节待处理
慢刷 1.25x ≈ 31小时44分 · 快刷 ≈ 17分24秒   ← 金色，当前模式在前
[ ██████████░░░░░░ ]  12 / 87            ← 运行中才出现
[4/87] 打开 继承和弘扬党的优良传统与作风

▶  开始刷课（87 节）                      ← 唯一的主按钮，大号红色
▾ 设置                                    ← 收起后界面只剩按钮和状态
   模式   [快刷] [慢刷]
   倍速   [1.25] x（仅慢刷）
   每批   [10] 节   ☑ 全部
   并行   ☐ 多标签分工   并行度 [2]
   后台   ☐ 保活有声（有轻微声音，抗节流更稳）
   长任务请关闭浏览器的「睡眠标签页 / 内存节省 / 标签页卸载」… 怎么关？
   ▸ AI 答题配置 · 未配置          ← 默认收起，点开才露出端点/Key/模型
   [刷新页面重载数据]
```

| 元素 | 说明 |
|---|---|
| 主按钮 | **空闲 = 「▶ 开始刷课（N 节）」，运行中 = 「⏹ 停止」**，一个按钮干两件事，不会找不到 |
| 入口 / 模式 | 右上角一行显示当前页面类型与模式 |
| N 节待处理 | 统一按「节」计数；运行中变成「剩余 X 节」 |
| 金色行 | 耗时预测，当前模式排在前面 |
| 进度条 | 运行中显示，含 `12 / 87` |
| 设置 | 可折叠，**运行中自动收起**，避免误改 |
| 剩余 X 节 · 已用 X | 运行中**每秒**刷新（走 1s 看门狗，不依赖整面板重渲染） |
| 运行中倍速 `− 1.25x +` | 慢刷时才出现，**点了立刻改当前 video 的 playbackRate**，进度和预估同步刷新 |
| 右上角 ✕ | 关闭面板后右下角留一个红色圆钮「知」，点它随时唤回 |
| 设置 → AI 答题配置 | **默认折叠**，标题显示 `未配置` / `已配置（模型名）`，点开才露出端点、Key、模型和测试按钮 |
| 后台 → 保活有声 | 勾上后不再静音（`volume=0.01`），后台抗节流更稳，代价是有点声音 |
| 每批 N 节 | **总数语义**：跨培训班累计，不是每个班各 N 节 |
| 并行 → 多标签分工 | 多个标签各领不同的课，不重复（见「多标签并行」） |
| 并行 → 并行度 | 同时最多几个标签在跑（1–9）；超额排队的标签显示 `并行 0/2（排队中）` |

配置存在 `localStorage`（`zna.cfg` / `zna.pos`），刷新不丢。并行相关的 `zna.lease` / `zna.slots` 是运行时状态，过期自动清理。面板可拖拽、可折叠（`─`），带位置记忆。

### 位置自愈

拖拽位置会被持久化，窗口缩小 / 换屏幕后旧坐标可能跑到可视区外 —— 表现就是**「面板存在但看不见，刷新也没用」**。三层防护：

1. 拖拽时实时夹取，**根本拖不出屏幕**
2. 恢复保存位置时 `clampPos()` 夹回视口（`innerWidth - panelWidth - 8`）
3. `window.resize` 后 200ms 重新夹取并回写 `zna.pos`

实测三种刁难场景全部自动归位：

| 场景 | 结果 |
|---|---|
| 存了屏幕外坐标 `(3000, 2000)` | 夹到 `(930, 760)` |
| 窗口从 1200 缩到 800×600 | 夹到 `(530, 560)` |
| 鼠标硬拖到 `(3000, 2000)` | 停在 `(930, 760)`，拖不出去 |

万一还遇到，Console 一句就能救：

```js
localStorage.removeItem('zna.pos'); location.reload();
```

---

## 工作原理

> 仅用于说明实现思路。所有请求都由页面自身发出并携带平台签名，脚本不伪造任何 token。

### 数据层级

```
我的培训班
         └ GET  trainingclass/classList.do?curPage=1&numPerPage=30&orderType=1
                → body.classArr[]，每条一个 classId
                  classState: '1' 进行中 / '2' 已结束   ← 注意是字符串

培训班   trainingClassId
         └ GET  trainingclass/queryCourse.do?trainingClassId=…
                → body[]，每条一个 courseId

我的课程 （无父级）
         └ GET  course/myCoursesList.do?required=-1&sortType=1&curPage=1&numPerPage=30
                → body.courseArr[]，含 courseId + costTime(分钟) + isCompleted + learningProgress

学习地图 studymapId
         └ POST studymap/queryStudyMapPushStaffList.do
                reqStatus=0 未学习 / 1 已学习
                → body.list[]，每条一个 studymapId
         └ POST studymap/queryStudymapGate.do       → 关卡
         └ POST studymap/queryStudymapGateTask.do   → taskList[]
                resourceType === 1 → 课程，resourceId 即 courseId

课件     courseWareId
         └ GET  course/play/queryStatus.do?courseWareId=…&courseId=…
         └ POST course/progress/reportLearnProgress.do
                { courseId, courseWareId, latestTime, isPlayEnd }
```

### 关键结论

- 进度接口只认 `latestTime`（**最后播放位置**），不校验累计观看时长
- 但 `latestTime` 必须 ≤ 真实时长，乱填会被服务端**静默丢弃**（返回 `success:1` 但不算完成）
- 因此快刷必须先读到 `duration`，再跳到 `duration - 2`，让播放器自己触发 `isPlayEnd: 1` 的上报
- 请求头带 `nonce` + `sign` 签名，直接 `fetch` 会返回 `{"code":-4,"message":"请先登录"}`；但**签名不覆盖 body**，理论上可改写 POST 体

### 五个易踩的坑

1. **跳转回弹**：`currentTime` 设完再 `play()`，App 会把位置拉回原处。脚本做了 `readyState ≥ 2` 等待 + 设完校验重试（最多 8 次）
2. **弹窗拦截点击**：`请始终保持课程窗口最大化` 是个全覆盖 `MuiDialog`，还会反复重建。脚本每 800ms 扫一遍删除
3. **白屏（SPA 崩溃）**：最坑的一个。清理弹窗时如果直接 `el.remove()` 掉 `.MuiDialog-root`，就把**React 管理的节点**从 DOM 里摘了，虚拟 DOM 与真实 DOM 失配，React 下次卸载时抛 `NotFoundError: removeChild`，整个页面白屏（面板因为是脚本注入在 React 容器外，反而还活着）。

   正确做法只做两件事，**绝不 remove**：

   ```js
   // ① 点它自己的按钮，让 React 正常卸载
   btn?.click();
   // ② 关不掉就隐藏 + 点击穿透
   el.style.display = 'none';
   backdrop.style.pointerEvents = 'none';
   ```

   另外加了白屏看门狗：运行中若检测到 `body.innerText` 长度 < 30 且没有 `<video>`，自动 `location.reload()` 抢救（一分钟最多一次）。

4. **`isPlayEnd:1` 是离开页面时才补发的**：一开始在课程页里等完 `ended` 就判定成功，结果除了第一节全是 `?`（播完但无回执）。实测这个上报在路由切换时才触发，所以必须**先切走再判定**：

   ```js
   await finishCourse(id, name, tag, LIST_HASH);   // 内部先 location.hash = exitHash，再查 ENDED_OK
   ```

   判定也改成累计集合 `ENDED_OK`（按 courseId 命中 `isPlayEnd:1`），不再只看最后一次上报。

5. **弹窗反复重弹，行内样式压不住**：`el.style.display='none'` 会被 MUI 的重渲染冲掉（它整体重写 `style` 属性）。必须用 CSS 规则 + 属性标记：

   ```js
   // 注入一次
   [data-znh-hide="1"] { display: none !important; }

   // 每次可见就打标，不设"永久跳过"
   el.dataset.znhHide = '1';
   ```

   实测：app 把 `style` 改回 `display:block` 后，`getComputedStyle().display` 仍然是 `none`。

6. **评分弹窗导致假死**：每节课播完平台会弹「评分 / 提交评分」。它不是屏蔽词，会把页面盖住，导致**后续每一节都找不到 `<video>`，全部超时跳过**（曾表现为 `[2/58] ✗ 无视频/超时` 连挂）。

   处理方式是两层：
   - 已知干扰弹窗白名单加上 `提交评分|课程评分|请评分|评价课程`
   - 运行中改用**激进模式**：任何 `MuiDialog-root` 只要文本 <300 字且不含 `考试|答题|问卷|题目|验证码|人脸|实名`，一律移除

   ```js
   const BLOCK_WORDS = /窗口最大化|保持最大化|倍速异常|请勿切换|评分|评价课程/;
   const KEEP_WORDS  = /考试|答题|问卷|题目|验证码|人脸|实名/;   // 业务内容，绝不删
   ```

   这样评分框被清掉、考试框留着，不会再连锁卡死。

---

## 耗时预测怎么算的

每个课程项都带 `costTime`（单位：**分钟**，即片长），预测公式：

```
快刷 ≈ 待处理数 × 12 秒
慢刷 ≈ Σ(costTime) × 60 ÷ 倍速
```

- 12 秒是实测值（跳转 ~2s + 等 ended ~4s + 提交 3s + 路由切换 ~3s），可通过 `CFG.fastPer` 调整
- 慢刷中途改倍速会实时重算剩余时间；`playToEnd` 的等待上限按 **1x** 估（`duration + 180s`），所以调慢也不会被误判「未播完」
- 慢刷按输入框里的倍速实时换算，改倍速立刻重算
- 分批时只统计**本批**要处理的数量，不是全部
- **学习地图的任务没有片长字段**，见下节「为什么地图拿不到片长」
- 没有片长时，脚本会用**片长缓存**（`zna.dur`，边跑边记）按已知项均值外推，所以跑过一轮之后地图也能预估
- **没有任何片长数据时**（地图首次进场、签名头过期），面板会明确提示原因，不会瞎编数字
- `isCompleted` 或 `learningProgress >= 100` 的项自动排除，预测只算真正待处理的

---

## 后台播放保活（6 个坑）

切到别的标签页还能继续刷，光伪造 `document.hidden` 是不够的。实际有 6 层：

| # | 坑 | 处理 |
|---|---|---|
| ① | 页面被判 hidden，平台主动暂停 | `Object.defineProperty(document,'hidden',{get:()=>false})` + `visibilityState` + `hasFocus()=>true` |
| ② | 平台监听 `visibilitychange` / `blur` / `pagehide` / `freeze` | 捕获阶段 `stopImmediatePropagation()`，运行中直接吞掉 |
| ③ | 后台 `requestAnimationFrame` 不再触发，靠 rAF 计时的播放器会"卡住" | 真实 hidden 时把 `requestAnimationFrame` 降级成 `setTimeout(cb,32)` |
| ④ | 平台自己调 `video.pause()` 停掉播放 | 打补丁：`running && realHidden()` 时忽略 `pause()`（只针对当前 video，不影响切课程时的正常卸载） |
| ⑤ | 后台计时器被节流到 1 次/分钟，看门狗变瘸子 | 用 **Web Worker** 里跑 `setInterval` 作备份心跳（CSP 禁 blob worker 时静默降级） |
| ⑥ | 静音播放不算"有声"，仍会被 intensive throttling 盯上 | 可选「后台保活有声」：`volume=0.01` + 取消静音，占住音频输出 |

真实读取可见性要靠原始 getter，绕过自己的伪造：

```js
const _hiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
const realHidden = () => _hiddenDesc.get.call(document);
```

实测（切到新标签页把课程页顶到后台）：

```
已切后台 | document.hidden = False | visibilityState = visible
后台调用 pause() 后 paused = False          ← 被拦下
后台 15 秒：ct 477.0 → 492.0（前进 15.0s，1x）  ← 满速推进，没被节流
```

- 面板「设置 → 后台 → 保活有声」默认**关闭**（全程静音）。开启后有轻微声音，但抗浏览器节流更稳。
- 建议：慢刷挂长任务时开着；快刷十几秒一节，没必要。

---

## 能不能直接调接口拿片长？

**能。** 平台每个请求带 `headermap`（内含 `nonce` + `sign`）+ `sid`：

```js
// 裸 fetch
{"code":-4,"message":"请先登录"}

// 带上从页面真实请求里抓到的 headermap / sid
{"code":"0","message":"操作成功"}
```

关键实验：抓到一份签名头后**改掉 URL 参数**（`curPage=1` → `curPage=2`）重放，服务端依然返回 `code: 0`。说明**签名不绑定 URL 参数**，一份头可以重放任意只读接口。

于是脚本在 `document-start` 阶段钩住 `XMLHttpRequest.prototype.setRequestHeader` 和 `window.fetch`，把 `headermap` / `sid` 存下来：

```js
async function apiGet(path) {
  const r = await fetch(API_BASE + path + '&os=99', { credentials: 'include', headers: AUTH });
  const j = await r.json();
  return String(j.code) === '0' ? j.body : null;
}
```

拿到这个能力后，「我的培训班」页面一加载就能把每个班的课表拉下来：

```
// 只传 classId 就够，其余参数都可省
trainingclass/queryCourse.do?trainingClassId=20261114725157

→ 30 节课，每节带 costTime(分钟)
```

实测效果（19 个培训班，2 个进行中）：

```
预测: 快刷 ≈ 17分36秒 · 慢刷 1.25x ≈ 32小时12分 · 共 88 节
缓存: {班A: {n:58, mins:1498}, 班B: {n:30, mins:917}}
     88 × 12s = 1056s = 17分36秒        ✓
     (1498+917)/1.25 = 1932min = 32h12m ✓
```

**注意**：签名头里的 `nonce` 带时间戳，过期后返回 `-4`，刷新页面即可。脚本只在只读 GET 上用它，不伪造任何写入请求。

---

## 为什么地图拿不到片长（深扒记录）

结论：**学习地图整条链路上都没有片长字段**，只能靠跑的时候自己量。证据：

| 接口 | 字段 | 结果 |
|---|---|---|
| `studymap/queryStudymapGateTask.do` | `taskList[]` | 固定 24 个字段，逐个查过：`cornerMarkInfo` `coursewareType` `endTime` `isAppAnonymous` `isObligatory` `isRemove` `isSceneDialog` `pointScore` `points` `questionHasSubmitted` `questionSubmitTimes` `resourceId` `resourceImage` `resourceParentId` `resourceParentName` `resourceStatus` `resourceType` `sortNo` `sourceType` `specialBonusRatio` `status` `studyMapMode` `studymapGateTaskId` `taskName` —— **无任何 time/duration/cost 字段** |
| `studymap/queryStudymapGate.do` | 关卡 | 有 `taskNum` / `finishTaskNum`（数量），无时长 |
| `course/queryCourseDetail.do` | `costTime` | 实测 3 门视频课全为 **`null`** |
| `course/queryCourseBaseInfo.do` | `coursePeriod` | `null` |
| `course/play/queryStatus.do` | `maxPlayTime` | 有值（8 / 270 / 4331），但**不是总时长** —— 培训班那门课实际 1862s，这里只有 30。它更像"历史最大播放位置" |

对照：`trainingclass/queryCourse.do`（培训班）和 `course/myCoursesList.do`（我的课程）返回的 `costTime` **是有值的**（单位分钟）。所以片长只在这些"列表类"接口里冗余返回，地图的任务对象没有。

**最终方案**：`zna.dur` 缓存 + 均值外推。

```js
// 每门课读到真实 duration 就存下来
saveDur(courseId, v.duration);

// 预测时：已知项按实际，未知项按已知均值补
const perMin = sumMin / known.length;
const totalMin = sumMin + perMin * (n - known.length);
```

实测 12 个地图任务，写入 2 个已知片长后：

```
空缓存  → 快刷 ≈ 2分24秒 · 慢刷 片长未知
2门已知 → 快刷 ≈ 2分24秒 · 慢刷 1.25x ≈ 6小时4分 (2/12 已知片长，余按均值补)
```

跑完一轮后缓存就齐了，第二次进场预估直接准。

### 其它小修

- 运行中**锁定入口类型**（`RUN.kind`），跳到 `courseDetail` 时不会再显示「未见入口页」
- 进度按「节」统计（`RUN.total = stats().n`），不会再出现「完成 7/2」这种倒挂

---

## 已知限制

- 学习地图里的**测试 / 问卷 / 作业**（`resourceType !== 1`）一律跳过 —— 这些需要真人作答
- 若某节课没有视频（纯图文/音频），脚本会超时并跳过
- 快刷的时间戳痕迹很明显：多节课程的完成间隔只有十几秒，后台一对比 `costTime` 就会露
- 慢刷总耗时 = 全部时长 ÷ 倍速，几百小时的任务量请自行评估
- 「我的培训班」入口只处理 `classState === '1'`（进行中）的培训班，已结束的自动跳过
- 培训班列表接口分页 30 条/页，超过 30 个班的账号只会拿到第一页
- 并行度上限 9；并行依赖 `localStorage`，不同浏览器 profile / 无痕窗口之间不共享，无法跨窗口协作
- 「跳过已完成」第一层依赖签名头，失效时会退化到「进课程页看徽章」，正确性不变但每节多花约 2 秒

---

## 风险提示 / Disclaimer

- 本脚本仅用于**个人学习辅助**，请自行确认是否违反你所在组织的规定与平台服务条款
- 自动化完成强制培训可能违反合规要求，产生的后果由使用者自行承担
- 平台可能随时更新接口或增加检测（如判定 `currentTime` 跳变、鼠标行为分析），脚本不保证长期可用
- 作者不对使用本脚本造成的任何损失负责

---

## 多标签并行

### 怎么用（四步）

**前提**：所有标签页必须在**同一个浏览器 profile** 里（普通窗口的多标签，或同一个窗口的多标签都可以）。不同 profile、无痕窗口、不同浏览器之间**不共享** `localStorage`，并行不生效。

**① 开 N 个标签页，都打开同一个班**

```
https://www.zhi-niao.com/.../#/home/myTrainingCourseList/20261113724969?online=1
```

「我的课程」页 `#/home/myCourse` 同理。

**② 任意一个标签勾上「并行 → 多标签分工」**

设置区里长这样：

```
▾ 设置
   每批   [10] 节   ☑ 全部
   并行   ☑ 多标签分工   并行度 [2]
```

> 💡 配置存在 `localStorage`，**同源所有标签共享**。所以只需要勾一次，其它标签**刷新一下页面**就同步了，不用一个个点。

**③ 设「并行度」**

这是**同时最多几个标签在跑**（1–9，默认 2）。开 4 个标签但并行度设 2，就是 2 个在跑、2 个排队。

**④ 每个标签都点「开始刷课」**

它们会自动分工，**不需要手动错开批次**。

### 跑起来长什么样

**抢到槽位的标签**（面板多一段 `并行 2/2`）：

```
入口 培训班                    慢刷 1.5x
58 节待处理 · 并行 2/2
剩余 58 节 · 已用 12秒
[1/58] 打开 严守党的政治纪律和政治规矩（一）
```

**没抢到槽位的标签**（显示 `并行 0/2（排队中）`，日志会写）：

```
并行度已满（2/2），排队等空位…
```

它每隔一会儿重试，队友跑完一节空出槽位后，**3 秒内**自动接手：

```
拿到空位，开始
```

**分工效果**：三个标签跑同一个 58 节的班，日志里不会出现同一节课被两边同时处理 —— 每节只有一个标签领到（`zna.lease`），其它标签直接跳过。

### 中途想加/减并行

| 操作 | 效果 |
|---|---|
| 某个标签点「停止」 | 立即释放槽位 + 当前租约，排队的标签马上接手 |
| 直接关掉某个标签 | 槽位 25 秒后过期、租约 90 秒后过期，自动被接手 |
| 关掉「多标签分工」 | 该标签立刻释放槽位，退回单标签模式 |
| 把并行度调小 | 已占用的槽位不会立刻被踢，跑完一节自然收敛 |

### 两个常见误区

1. **并行度设得比实际标签多** —— 没有意义，多出来的槽位只会空着（比如 2 个标签但并行度设 5）
2. **想用无痕窗口多刷一倍** —— 无痕窗口是独立 profile，`localStorage` 不共享，两边会**重复刷同一批课**，等于白跑

### 机制

两层状态都存在 `localStorage`（同源所有标签共享）：

| 层 | key | TTL | 作用 |
|---|---|---|---|
| **任务租约** | `zna.lease` | 90s | 某节被某标签领走，其它标签直接跳过 |
| **并发槽位** | `zna.slots` | 25s | 限制同时运行的标签数，超出就排队 |

- 运行中约每 20s 续一次租约、每 5s 续一次槽位
- 标签崩溃或被关闭后：租约 90s 过期、槽位 25s 过期，**其它标签会自动接手**
- 点「停止」立即释放当前租约与槽位，不会占着坑
- 并行关掉时两层机制全部短路，行为与单标签完全一致

### 实测数据

三路全后台跑 30 秒：

| 标签 | 实际推进 | `playbackRate` | 结论 |
|---|---|---|---|
| tab0 | 1.00x | 1.5 | 该视频解码跟不上 1.5x |
| tab1 | 1.50x | 1.5 | 正常 |
| tab2 | 1.50x | 1.5 | 正常 |

关键发现：

- `document.hidden` 被脚本伪造后恒为 `false`，后台标签**不会**被平台暂停
- 把 tab0 切到**前台**也还是 1.00x → 不是后台节流，是**该视频本身解码跟不上**（`playbackRate` 稳在 1.5，媒体时间却按 1.0 走）
- 所以瓶颈不在平台、也不完全在带宽，而在**本机解码能力 + 单个视频码率**

### 注意事项

1. 开 2–3 路可行，总吞吐 ≈ Σ(每路实际倍速)；开太多反而互相拖慢
2. 某一路长期卡在 1.0x 是该视频的问题，多开救不了 —— 单独跑也一样
3. **务必关掉浏览器的睡眠标签页 / 内存节省**，否则长任务会被冻结（面板里有「怎么关？」清单，见下节）
4. `everyDayLimitValue: 28500`（约 7.9 小时/天）是**按天累计**的，多路只是让当日额度更快刷完，**突破不了上限**
5. 并行度设得比实际打开的标签多没有意义，多出来的槽位只会空着

### 关掉睡眠标签页 / 内存节省

| 浏览器 | 路径 |
|---|---|
| **Edge** | 设置 → 系统和性能 → 关闭「使用睡眠标签页节省资源」；效率模式选「从不」 |
| **Chrome** | 设置 → 性能 → 关闭「内存节省程序」；节能模式选「从不」 |
| **Firefox** | 设置 → 常规 → 取消「卸载不常用的标签页」 |
| **Safari** | 设置 → 标签页 → 自动关闭标签页选「从不」 |
| **Windows** | 电源选项 → 把「使用电池时空闲后关闭硬盘/休眠」设为「从不」 |
| **macOS** | 系统设置 → 锁定屏幕 → 显示器关闭时不进入睡眠；或终端跑 `caffeinate -dims` |

脚本本身也有兜底：主线程 tick 间隔 >15 秒就判定被冻结，日志会直接报

```
⚠ 主线程卡了 42 秒，标签页可能被浏览器冻结了
请关闭「睡眠标签页 / 内存节省 / 标签页卸载」，否则长任务会断
```

## 考试页粘贴被禁用怎么办

知鸟考试页带 `copyPasteEnabled: 0`，会**全局**拦截 `paste` / `contextmenu` / `selectstart`，连脚本面板里的输入框都中招，导致 API Key 粘不进去。

三种解法，任选：

1. **在非考试页填 Key**（最省事）。Key 存在 `GM_setValue`，一次填好全局可用。打开任意课程页填完，再进考场。
2. **直接粘贴**。脚本在 `document-start` 就往 `window`/`document` 注册了捕获阶段监听，比页面层更早，遇到目标在 `#zna-panel` / `#zna-ai-card` 内就 `stopImmediatePropagation()`，页面拦截器收不到事件。`Ctrl+V` 的 `keydown` 也一并放行。
3. **点「读剪贴板」**。走 `navigator.clipboard.readText()`，绕开 DOM 事件，粘贴被彻底禁死时的后路（需要浏览器授权剪贴板读取）。

实测（模拟平台式全局拦截器）：

```
被拦截的目标: ['root']        ← 只有页面元素，没有 zna-llm-key
Ctrl+V 被拦:  []             ← 输入框里的 Ctrl+V 没被拦
```

## 版本历史

完整改动记录见 [CHANGELOG.md](CHANGELOG.md)。当前版本 **v4.4.1**。

## 路线图

- **v4.0.0 规划中**：AI 答题助手 —— 见 [ROADMAP-v4.md](ROADMAP-v4.md)

  范围已确认：**弹题自动完成，练习与正式测试只给建议**（自动交卷永不做）。

## License

MIT
