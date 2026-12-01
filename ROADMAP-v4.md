# V4 规划：AI 答题助手

> 状态：**M1 侦察已完成 ✅**，待开发 M2
> 目标版本：`v4.0.0`
> 确认日期：2026-11-30

---

## 一、范围与边界

### 做什么

| 场景 | 行为 |
|---|---|
| **弹题**（视频内覆盖层） | 自动捕获 → 调模型 → 自动填充 → **自动确认**（不答会卡住播放） |
| **练习 / 作业** | 自动填充 + 展示解析，**提交由用户点** |
| **正式测试**（`resourceType !== 1`） | **只给建议答案 + 解析**，选答与交卷全部人工 |
| 正式测试 · 可选「自动答题」 | 用户显式开启后自动填入 + 自动下一题，置信度低于阈值会停下；**交卷仍必须人工** |

### 不做什么（明确排除）

- ❌ **不自动交卷**，尤其不碰 `继续教育测试` / `终极测试`
- ❌ 不绕过人脸识别、验证码、防切屏检测
- ❌ 不上传账号密码、Cookie、身份证等任何凭据到第三方
- ❌ 不做「题库穷举 / 遍历刷分」

**理由**：弹题和练习是理解性检查；正式测试是金融科技条线的专业资格认证，自动通过属于替考。助手的价值是「省掉翻资料的时间」，不是「替你取得资格」。

---

## 二、架构

```
┌──────────────┐  MutationObserver   ┌──────────────┐
│  答题界面 DOM │ ──────────────────> │ QuestionBox  │  结构化：题干 / 题型 / 选项
└──────────────┘   (去重 + 防抖)      └──────┬───────┘
                                             │ prompt
                                      ┌──────▼───────┐
                                      │  LLM Client  │  OpenAI 兼容协议
                                      │ GM_xmlhttpRequest
                                      └──────┬───────┘
                                             │ {choice, confidence, why}
                                      ┌──────▼───────┐
                                      │ AnswerPanel  │  建议 + 解析 + [采用] 按钮
                                      └──────────────┘
```

### 模块划分

| 模块 | 职责 | 依赖 |
|---|---|---|
| `QuizScanner` | 监听 DOM，识别题目出现，抽取题干/选项/题号 | MutationObserver |
| `QuestionBox` | 题目归一化模型 + 文本 hash 去重 | — |
| `LLMClient` | 请求封装、重试、超时、降级 | `GM_xmlhttpRequest` |
| `AnswerPanel` | 渲染建议答案、解析、置信度、采用按钮 | 面板 UI |
| `Config` | 端点/Key/模型/行为开关，存 `GM_setValue` | — |
| `WrongBook` | 收集答错与低置信度题，导出复习清单 | localStorage |

---

## 三、关键技术点

### 1. CORS —— 页内 `fetch` 必然失败

`api.deepseek.com` 不返回 `Access-Control-Allow-Origin`，页内请求会被浏览器拦。必须走油猴的 `GM_xmlhttpRequest`：

```js
// ==UserScript==
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      api.deepseek.com
// @connect      *
// ==/UserScript==
```

`@connect *` 是为了让用户能填任意端点（本地 Ollama `localhost:11434`、自建网关、OpenRouter、OneAPI）。**申请 `*` 权限时 Tampermonkey 会弹窗告知用户**。

### 2. API Key 存储

| 方案 | 评价 |
|---|---|
| `localStorage` | ❌ 页面脚本可读，等于把 key 暴露给知鸟前端 |
| `GM_setValue` | ✅ 存在油猴沙箱，页面上下文读不到 |

仍是**明文落盘**，面板里必须标注：

> Key 保存在本机浏览器，请勿在公用电脑使用。切换设备需要重新填写。

### 3. 结构化输出（v4.0.0 已实现）

**选型结论：用 JSON mode，不用 function calling。**

单选分类这种"输出极小、schema 固定"的任务，function calling 多出来的 `tool_calls` 结构只会增加失败面；DeepSeek 的 function calling 还标注 beta，实测偶发不按 schema 调用。JSON mode 是官方主推路线，且 OpenAI/vLLM/Ollama/OneAPI 基本都兼容。

三层容错：

| 层 | 做法 |
|---|---|
| 1 | `response_format: {type:'json_object'}`；prompt 中必须出现 "json" 并给出 schema 示例 |
| 2 | 端点返回 400 且提到 `response_format` → **自动去掉该参数重发**（兼容 Ollama/老网关） |
| 3 | 空内容 / 解析失败 → 带上错误输出**修复重试一次**（`max_tokens` 提到 600，避免 JSON 被截断） |

解析兜底收紧过：只认 `"choice"\|"choices"\|"answer"` 键，**不再裸猜数字**（旧版 `\b([1-9])\b` 会误匹配解析文字里的数字）。

参数上 `temperature: 0`，答题要确定性不要发散。

DeepSeek / GPT 均支持 `response_format: { type: 'json_object' }`。Prompt 要点：

```
你是课程答题助手。请从选项中选出唯一正确答案。
只输出 JSON，不要多余文字：
{"choice": <从 1 开始的选项序号>, "confidence": <0~1>, "why": "<30 字内依据>"}

【题干】...
【选项】
1. ...
2. ...
```

输出同时兼容单选与多选：单选 `{"choice": 1}`，多选 `{"choice": [1,3]}`，统一归一化成 `idxs[]` 再按选项数量做范围校验。

### 4. 防抖与限流

React 每次重渲染都会触发 MutationObserver，必须三层收敛：

1. **文本 hash 去重**：`hash(题干 + 选项)`，同一题只请求一次
2. **观察器防抖**：300ms
3. **请求串行**：并发恒为 1，两次请求间隔 ≥ 500ms

### 5. 降级链

```
LLM 正常        → 建议答案 + 解析
超时 / 4xx/5xx  → 重试 1 次 → 仍失败进下一级
Key 未配置      → 启发式：最长选项 / 含"以上都对" → 标记"启发式"
全部失败        → 标记 ? 交人工
```

**任何情况下都不静默提交**。

### 6. 成本预估

单题约 250 tokens 输入 + 60 输出。DeepSeek 定价下，100 题约 **几分钱**。面板显示累计 token 用量。

---

## 四、配置结构

```js
// GM_setValue('zna.llm', {...})
{
  baseURL:   'https://api.deepseek.com/v1',
  apiKey:    'sk-xxxxxxxx',
  model:     'deepseek-chat',
  timeoutMs: 8000,
  maxTokens: 300,
  temperature: 0.2,

  // 行为开关
  autoPopup:      true,    // 弹题：自动填充并确认
  advisePractice: true,    // 练习：给建议，不自动提交
  adviseExam:     true,    // 正式测试：只给建议
  minConfidence:  0.5,     // 低于此值标黄提醒
}
```

面板新增「AI」分区：端点、Key、模型、`测试连接` 按钮、累计用量。

---

## 五、分阶段落地

| 里程碑 | 交付物 | 验收标准 | 预估 |
|---|---|---|---|
| **M1 侦察** | 弹题 / 练习 / 测试三类页面的 DOM 快照 + 网络接口清单 | 能稳定定位题干、选项、提交按钮；知道答题是 XHR 还是表单 | 0.5 天 |
| **M2 弹题** | Scanner + LLMClient + 自动填充确认 | 视频中弹题 100% 自动通过，播放不中断 | 1–2 天 |
| **M3 配置层** | AI 设置面板 + 连接测试 + 用量统计 | 换模型/端点无需改代码；测试连接能报具体错误 | 1 天 |
| **M4 练习/测试** | 建议模式 + 解析展示 | 只填不提交，用户点选后才生效 | 1 天 |
| **M5 错题本** | 收集答错/低置信度题，导出 Markdown | 可导出复习清单 | 0.5 天 |

**M1 已完成**，结果见下节。

---

## 五之二、M1 侦察结果

侦察对象：`2026年全员安全意识`（`examDetail/2163914`，10 题单选 / 30 分钟 / 100 分 / 80 及格 / 次数无限）

### 路由

```
#/home/examDetail/{examId}?classId={classId}&source=0&examType=online
```

### 接口清单

| 接口 | 方法 | 说明 | 可用性 |
|---|---|---|---|
| `exam/new/queryNewExamPaper.do` | POST `{examId}` | 返回 `attemptId`、`questionIdList[]`、`testNo`、`versionNo` | ✅ |
| `exam/new/queryQuestionDetail.do` | POST `{examId, questionIds[], questionNodeIds[], testNo, attemptId}` | 题目详情 | ❌ **返回加密 base64 密文**（12.7KB），前端解密后渲染 |
| `exam/new/queryNewExamRemainTime.do` | GET | `{remainSeconds, recognitionStatus}` | ✅ |
| `exam/new/getNewExamDetails.do` | GET `?testId` | 考试配置 + 反作弊开关 | ✅ |
| `exam/new/queryQuestionAnswer.do` | POST | 标准答案 | ❌ 返回 37B（需权限） |

**结论：题目只能从 DOM 读，走不了接口。** 但 DOM 里就是明文，够用。

### DOM 结构（已验证）

```html
<div id="164501490">                      <!-- 容器 id = questionId，最稳的锚点 -->
  <div class="jss387 exam_question_box">  <!-- exam_question_box 是稳定类名 -->
    <div class="index-module__container--3OYVI">   <!-- CSS Module 类名稳定 -->
      <div class="jss572">题干…</div>
    </div>
    <div class="jss703">
      <div class="jss704">                        <!-- 选项行 -->
        <div class="jss688">
          <span class="jss689 single_ption_no">A</span>   <!-- 稳定类名（平台自己拼错成 ption） -->
          <div class="jss572">选项文本</div>
        </div>
      </div>
      …B / C / D
    </div>
  </div>
</div>
```

选择器方案：

```js
const box   = document.querySelector('.exam_question_box');
const qid   = box.closest('[id]').id;                       // 题目去重键
const stem  = box.querySelector('.index-module__container--3OYVI').textContent.trim();
const opts  = [...document.querySelectorAll('.single_ption_no')].map(n => ({
  key:  n.textContent.trim(),                               // "A"
  text: n.parentElement.querySelector('.jss572').textContent.trim(),
  row:  n.parentElement.parentElement,                      // 点击目标
}));
```

### 关键行为验证

- ✅ 点击选项 → **不发任何网络请求**，纯前端暂存
- ✅ `已答` 计数 0 → 1 正确变化
- ✅ 切换下一题结构完全一致（`qid` 从 `164501490` → `164501497`）
- ✅ 交卷按钮 = `DIV.jss337`（文本「交卷」）

**这条验证决定了整个 V4 的技术路线**：填充答案 = 点 DOM，**提交是独立动作**。所以「自动填 + 永不交卷」不只是策略约定，物理上也做不到误提交。

### 反作弊配置（本场考试实测）

```
invigilationLevel: 0        isFlipScreen: 0         isOpenScreenRecording: 0
isOpenScreenShot: 0         copyPasteEnabled: 0     isNeedSignature: 0
faceImgUploaded: null       recognitionStatus: 0    isAutoSubmit: 0
```

本场**无人监考、无切屏检测、无录屏/截屏检测、无人脸**，只禁用了复制粘贴。但这是**单场配置**，其他考试可能不同 —— 脚本必须每场读取 `getNewExamDetails.do` 的开关，遇到 `invigilationLevel > 0` 或 `faceImgUploaded` 要求时直接停手。

### 对后续里程碑的影响

- M2/M4 的 Scanner 只需观察 `.exam_question_box` 出现
- 去重键直接用容器 `id`（questionId），比文本 hash 更可靠
- **删除原计划里的「提交」相关代码路径**，不实现

### 已实现（v4.0.0 部分）

- ✅ LLM 客户端（`GM_xmlhttpRequest` 绕 CORS，无 GM 时回落 `fetch` 便于本地 mock 测试）
- ✅ JSON mode + 400 回退 + 修复重试 + 收紧解析
- ✅ 单选 / 多选 / 判断三种题型；题型标签在 `.exam_question_box` 的**父级** `div[id]` 里，作用域要从那里开始找
- ✅ 考试页扫描：`.exam_question_box` → 容器 `id` 去重 → 串行请求
- ✅ 建议卡：题干 + 建议选项 + 置信度配色 + 解析 + `[填入 X（不提交）]`；**标题栏可拖拽**，位置记忆在 `localStorage.zna.aipos`，越界自动夹回
- ✅ 反作弊体检：`invigilationLevel > 0` 或要求人脸/签名 → 直接停手
- ✅ 面板 AI 配置区：端点 / Key / 模型 / 测试连接

**未实现（故意）**：交卷、自动选答（考试场景）。「填入」必须用户点击。

> ⚠️ 侦察中我在一次真实 attempt 里点了一个选项（未交卷），该 attempt 会在 30 分钟后自动过期，占用次数 0（本场剩余次数无限）。

---

## 六、风险清单

| 风险 | 影响 | 缓解 |
|---|---|---|
| 平台更新 DOM | 选择器失效 | 多策略兜底 + 诊断按钮输出结构 |
| 模型答错 | 弹题卡住、练习留错题 | 低置信度标黄；弹题答错自动重试另一答案 |
| Key 泄露 | 费用被盗刷 | `GM_setValue` 隔离；文档标注公用电脑勿用 |
| 交互被判定异常 | 账号风控 | 请求串行 + 带随机延迟；不批量提交 |
| 考试合规 | 资格风险 | **交卷永不自动**，人必须确认 |

---

## 七、不做的事（复述）

> 自动交卷、绕过人脸、替考 —— 这些不在 V4 范围，也不打算在 v5 加。
> 助手负责把「翻 PPT 找答案」这件事变成 3 秒，剩下的判断留给人。
