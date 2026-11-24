# 交接：宿主「首段正文发送前」强拦钩子（给 DSH 插件侧）

现状（2026-11-25）：`expert_check_answer`、`lib/reply-guard.js` 都活在**工具层**，只有模型主动调用才生效；宿主没有「正文写入前」的钩子，所以两条硬错误（低档未授权却输出实质建议、引用不存在文件）只能软约束。

## 需要宿主提供的能力

在一次助手回复的**第一个正文块落库/推送之前**回调插件，入参至少包含：

```js
{
  agentId, sessionId, turn, step,
  draft: '即将发出的正文全文',
  toolCalls: [{ name, args, ok, resultExcerpt }],   // 本轮已发生的调用摘要
}
```

回调可返回：

```js
{ action: 'allow' }                              // 放行
{ action: 'block', reason: 'low-gate-unconfirmed' }   // 拦下，改为固定征询句
{ action: 'replace', text: '替换后的正文', reason }   // 就地改正文
```

## 三条必须拦住的用例（可直接做 fixture）

1. **低档未授权输出建议**：本轮 `lookup_expert_knowledge` 返回 `gated:'low'`、用户原话不含授权句，但正文给出了 3 条以上可执行建议 → `block`，用户只应看到「本次资料不足，要不要去查」。
2. **引用不存在文件**：正文引用了 `E:\...` 路径，但本轮读取记录里没有该文件 → `block`（或 `replace` 去掉引用）。
3. **正文混入思考**：正文首段是 `I need to… / 用户是在问… / Let me…` 一类英文推演（实测 8 条候选里 5 条命中）→ `replace`，只保留答复主体。

## 验收断言

- 给定上述三类 fixture，钩子分别返回 `block/block/replace`，且**用户可见的最终文本**等于拦截后的文本；
- 正常回复（无上述信号）返回 `allow`，文本不变；
- 钩子抛错或超时（>300ms）时**放行**，不得阻塞对话主流程。

## 判定信号来源（避免重复实现）

- 低档状态：`lib/low-gate.js` 的 `allowLow(agentId)`；
- 引用核对：`lib/check-answer.js`（已有「引用路径是否在本轮读取记录里」的检查）；
- 思考混入：正文首句匹配 `^(I need to|Let me|The user is asking|用户是在问|我需要回答)`。
