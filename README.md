# 记忆（@local/memory）

DSH 左侧菜单插件：把对话中值得长期保留的内容沉淀为四类记忆，在对话开始时自动注入，并按"记忆分"召回与过期。整体思路参照 LLM Wiki：每条记忆是一个可增量维护的"页"，支持登记、修改、召回与过期。

## 四类记忆与长期保留权重

| 类别 | 保留权重 | 回答的问题 | 写作要求 |
|---|---|---|---|
| 价值观（立身） | 35–40% | 我要什么、我在意谁 | 记在意的、承诺的与重要的关系 |
| 原则（判断准则） | 30–35% | 遇到这类事该怎么判 | 少而稳：只记通用、稳定的判断准则 |
| 最佳实践（标准动作） | 20% | 具体该怎么做 | 带边界：标明环境、版本与前提 |
| 经验（情境、结果、落差） | 5–10% | 当时发生了什么 | 记落差：情境、结果与预期差距（good case / 避坑指南） |

不记录工作流程日志、临时代码与一次性事实。

## 记忆分

```
记忆分 = 类别保留权重 × 保留度
保留度 = (1 - wFeedback) × (wTime × 时间衰减 + wAccess × 访问加成) + wFeedback × 反馈净值
```

- 时间衰减：按修改时间计算，半衰期 = 30 天 × 类别倍率（价值观/原则 ×6，最佳实践 ×3，经验 ×1）。
- 访问加成：`1 - e^(-访问次数 / 5)`；每次通过工具或面板召回累加访问次数（注入不计）。
- 反馈净值：`(赞 + 1) / (赞 + 踩 + 2)`，无反馈时为 0.5；用户对回答点赞/点踩会折算到产生该记忆的分数。

召回按记忆分倒序取 top 50。过期作用于**保留度**而非最终分（这样低权重的经验类不会被整体误清理）：保留度低于 `expireThreshold`（默认 0.15）且登记超过 `expireMinAgeDays`（默认 7 天）的记忆自动过期，置顶的记忆不参与过期；面板"清理低分记忆"按钮显示的就是当前可清理的条数。

## 能力

- 注入：`systemPrompt` 段落（关闭 `{{var}}` 插值），每次组装系统提示词时按分数倒序注入前 `injectLimit`（默认 20）条，受 `injectBudget` 字符预算约束；子代理会话不注入；观察期内（见下）的自动记忆不注入。
- 自动识别（防高频）：会话空闲 `captureIdleMs`（默认 5 分钟）后，把空闲窗内累积的多轮合并为**一次**提取；用户无亲自输入、输入过短（`captureMinUserChars`）或纯命令的轮次直接跳过，不发起模型调用。提取提示词要求"宁缺毋滥"，每条记忆必须带置信度，低于 `captureMinConfidence`（默认 0.7）的丢弃；单次最多入库 `captureMaxPerTurn`（默认 2）条。提取时把现有记忆清单传给模型：同主题输出 `targetId` 走增量合并（`mergeInto`），全新主题才新建；新建时若与**同类别**已有条目高度相似（正文 bigram ≥0.75 或标题相似 ≥0.6 且正文相似 ≥0.5；最佳实践边界明显不同即视为两条），不新建而是**强化已有页**（合并标签与空缺字段、刷新时间、累计访问）。类别是"页骨架"，跨类别不自动合并——同文不同类往往是判断分歧的信号，留给人工裁定。串行队列上限 5、等待中的空闲任务超限丢弃最旧、会话释放时取消其待提取任务、插件卸载时中止在途任务并清空计时器；子代理会话不触发。
- 观察期：`auto` 来源的新记忆进入 `captureProbationDays`（默认 3 天）观察期，期间**不参与注入**（面板显示"观察中"徽标）；被召回命中、点赞、人工编辑或再次命中强化后立即转正，到期仍零访问零反馈则直接过期。`auto` 来源的过期最小存活天数单独为 `autoExpireMinAgeDays`（默认 3 天），手动登记沿用 `expireMinAgeDays`。
- 反馈归因：监听 `feedback/message-put` / `feedback/message-delete`；反馈早于入库到达时，入库后回放该会话已有反馈。
- 工具：`memory`（`remember` / `recall` / `update` / `forget` / `list`）。
- 面板：左侧栏"记忆"入口，统计、四类筛选、搜索、按分数倒序的列表、新建/编辑、置顶、过期清理与恢复。

## 配置（cordis.patch.yml 的 config）

| 字段 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `dshHomePath('memory')` | 数据目录，记忆保存在 `memories.json` |
| `autoCapture` | `true` | 会话中自动识别 |
| `autoExpire` | `true` | 写入后自动执行过期 |
| `captureProvider` / `captureModel` | 跟随会话模型 | 自动识别使用的模型 |
| `captureIdleMs` | `300000` | 空闲窗：同会话多轮结束合并等待，空闲该时长后提取一次（0 = 每轮立即提取） |
| `captureMinUserChars` | `12` | 预筛阈值：用户输入低于该长度（且无显式记忆指令）的轮次跳过提取 |
| `captureMaxPerTurn` | `2` | 单次提取最多入库条数 |
| `captureMinConfidence` | `0.7` | 提取置信度门槛，低于该值直接丢弃 |
| `captureExistingLimit` | `80` | 送入提取提示词的现有记忆清单条数上限（0 = 不传入） |
| `autoExpireMinAgeDays` | `3` | auto 来源记忆的过期最小存活天数 |
| `captureProbationDays` | `3` | auto 新记忆的观察期天数（0 = 关闭观察期） |
| `halfLifeDays` | `30` | 基础半衰期 |
| `accessScale` | `5` | 访问次数饱和尺度 |
| `weightTime` / `weightAccess` | `0.6` / `0.4` | 保留度基础项权重（自动归一化） |
| `weightFeedback` | `0.25` | 反馈权重 |
| `kindWeights` | `value .375 / principle .325 / best .2 / experience .075` | 类别保留权重（自动归一化） |
| `kindHalfLife` | `value 6 / principle 6 / best 3 / experience 1` | 类别半衰期倍率 |
| `recallLimit` | `50` | 召回上限 |
| `injectLimit` / `injectBudget` / `injectMaxChars` | `20` / `6000` / `400` | 注入约束 |
| `expireThreshold` / `expireMinAgeDays` | `0.15` / `7` | 保留度过期阈值 / 最小存活天数 |

## 测试

```bash
node --test test/
```
