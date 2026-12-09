# 场边比赛技术台

技术台从本地二进制文件接收场边记录。它依照赛程、名单和事件顺序复核换人、进球与判罚。确认结束的比赛参加小组积分，未结束的比赛只显示技术记录。所有示例均为合成；本项目不连接真实赛场、报名系统或比分平台。

## 启动

使用 Node.js 22.15 或较新 22.x，安装锁定依赖后执行 `npm test`，或者执行 `npm run build && npm run acceptance`。验收会生成本地比赛文件，演示坏包隔离、比赛归档、成绩复查、查询换人，以及赛后资格改判、榜单发布与旧案重放。程序是离线命令行工具。

## 日常工作

- `npm start -- pack MATCH-JSON BUNDLE` 将编辑记录转换为比赛包，`inspect BUNDLE` 显示解析后的事件。
- `npm start -- archive SCHEDULE ARCHIVE [BUNDLE...]` 检查场地登记和全部来件后合并原始证据。完全相同的场边档案可重发，同一设备序号的不同内容或同一比赛的两份不同档案需人工处理。检查不通过时原输出不被替换。
- `npm start -- inventory ARCHIVE` 复核已归档比赛、来源大小和重复次数。
- `npm start -- review ARCHIVE REPORT` 产生可复算的 JSON，`check ARCHIVE REPORT` 核对历史报表与源材料，发现不同返回退出码 2。
- `npm start -- group ARCHIVE GROUP` 查询小组积分、比赛状态和比分来源。已完赛按胜三分、平一分、负零分排列，依次比较积分、净胜球、进球。相同数值按球队编号稳定展示。`qualify ARCHIVE GROUP SLOTS` 只在排定比赛均结束时给出确定晋级人选，晋级边界同分时列出待决队。
- `npm start -- timeline ARCHIVE MATCH FIRST LAST` 按包含起止序号的范围回看，`score-at ARCHIVE MATCH SECOND` 查询某秒内行动结束后的比分。相同时钟秒按事件顺序记录。
- `npm start -- players ARCHIVE MATCH` 查看换人和红黄牌影响下的个人在场时间，`bench ARCHIVE TEAM` 查看换人出处，`discipline ARCHIVE [GROUP]` 汇总已完赛的处罚，`lead ARCHIVE MATCH` 查询领先时间，`team ARCHIVE TEAM` 查询积分证据和赛程。
- `npm start -- compare BEFORE-ARCHIVE AFTER-ARCHIVE` 比较同一参赛范围两次检查的名次、比分变化与原始来源。

## 赛事办公室改判

场内记录是不可改写的事实来源；赛后办公室只通过带摘要的改判通知（`PSDN`）影响正式积分，通知编入与合档指纹绑定的案卷（`PSCS`）。原始比分、换人、红黄牌和 `group`、`review`、`discipline` 的结果始终反映真实场内动作。

- `pack-notice NOTICE-JSON NOTICE` 与 `inspect-notice NOTICE` 编解码改判通知。通知声明所属比赛 `match`、发出方 `recorder`、通知序号 `serial`、案内版本 `issue`、办公室时刻 `issuedAt`、`status`（`draft` 或 `approved`）、`scope`（仅支持 `result`）、可选 `reason` 以及同时给出两队的改判比分 `awarded`。
- `case ARCHIVE CASE [NOTICE...]` 校验并合并通知。未批准（草稿）、摘要损坏、指向未排定/未结束比赛或发出方无管辖权的通知整批拒收，既有案卷不被替换；同一比赛同一 `issue` 的两份不同通知、或相同 `issuedAt` 按冲突处理，完全相同的通知可重复发送。
- 正式积分只采纳已批准通知：同一比赛有多份批准版本时，`issue` 最大者生效，与文件到达顺序无关，因此先发未批准件、后发正式件或两份说明发反都能得到同一结果。裁决同时调整主客两队，`board ARCHIVE CASE GROUP` 同时给出每场的真实比分 `playedScore`、正式比分 `officialScore`、依据 `basis` 与通知摘要。
- `publish ARCHIVE CASE MOMENT LABEL` 在办公室时刻冻结一份带快照的榜单；时刻必须严格递增、标签不可复用。`publications ARCHIVE CASE` 列出全部发布点并复核快照。
- `replay ARCHIVE CASE GROUP MOMENT-OR-LABEL` 重放旧案：按数字时刻只采用该时刻前已批准的裁决，按标签则还原该次发布，并核对快照是否一致。`notices ARCHIVE CASE [MATCH]` 列出每份通知的草稿/被取代/生效状态。
- 改判不删除任何纪律事实：红黄牌仍以比赛包摘要为依据，可随时经 `discipline` 复核。案卷与合档指纹绑定，对不上的合档会被拒绝。


## 资料契约

赛程 JSON 的 `teams` 每项有 `id`、`group`、`name`、`sheet`。名单项包含运动员编号 `id`、球衣号 `jersey`、名字 `name`、资格标识 `eligible`。一场比赛有 `id`、`home`、`away`、独立登记号 `recorder`、半场时长 `half`、比赛时间上限 `maximum`、换人上限 `substitutions`、两队首发球衣号数组 `selections`。比赛组别取自球队。相同赛程中每两支队只安排一次交锋。

单场编辑记录声明 `match`、`recorder`、`serial` 及按写入顺序排列的 `actions`。每项有 `kind`、`second` 和可选的 `sequence`。阶段动作为 `start`、`half`、`resume`、`finish`。开场在零时刻，休息采用停止的比赛时钟，进球按当前有效球员确认，乌龙计入对方；换入者必须有资格且未曾上场。已被红牌或同场两黄罚下的球员不能参与后续动作。具体字段可参考 `examples/sample.ts`。

单场包与证据合档分别带有版本、小端长度、内部条目范围和内容摘要。非法字段、截断、额外尾部、声明冲突均有独立报错。摘要供离线发现不一致，在信任的本地环境使用。已知设备许可取自另行准备的赛程资料。

改判通知 `PSDN` 与案卷 `PSCS` 沿用同样的小端长度前缀和尾部 32 字节 SHA-256 摘要；案卷头部固定记录所绑定合档的 32 字节摘要，通知以原始字节流保存，发布点 `PSPB` 帧保存办公室时刻、标签与榜单快照摘要。所有二进制输入都有上限并在损坏时整体拒收。
