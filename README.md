# database-workload-replay-validator

事务感知的 workload trace 离线重放规划与验收器（Node.js 24.16.0，零运行时依赖，ESM）。

生产查询负载经过采样后重放到测试数据库时，参数分布、事务边界和锁等待都可能失真。
本工具**不连接任何数据库**，只消费录制的 workload trace（SQL 指纹、参数、事务边界、
隔离级别、失败事件、采样元数据），完成：

- 按捕获顺序恢复乱序事件，保证同一事务内语句顺序不变；
- 重建事务边界、隔离级别与只读/读写属性；对缺失的 `BEGIN/COMMIT/ROLLBACK` 物化可执行合成请求；
- 把只读查询与写事务分配到隔离的读/写连接池，并对交织事务做连接着色；
- 显式标记采样偏差、事务内缺序列、缺失 SQL / 未解析指纹、参数分布漂移、
  热参数倾斜、失败与事务中止等风险；
- 输出可直接交给重放执行器的 `plan` JSON（每个请求的 `execute/skip`、连接归属、顺序、预期失败）；
- 用确定性虚拟时钟模拟锁等待、等待图死锁、锁超时、连接故障和整事务重试，
  对多个并发副本运行量化门禁并输出 `acceptance` 报告。

> 本仓库不包含数据库驱动、不发起任何网络连接，也不连接真实数据库；
> 锁调度是可重复的进程内模型，用于验证事务语义、依赖顺序、重试和资源预算。

## 快速开始

```bash
node --test                 # 运行全部 node:test 测试
node src/cli.js examples/workload-trace.json        # 输出规划 JSON 到 stdout
node src/cli.js examples/workload-trace.json --out /tmp/plan.json
node src/cli.js trace.json --registry fingerprints.json --baseline baseline.json --strict
npm run acceptance                 # 运行 4 个并发副本的确定性验收门禁
node src/cli.js acceptance --replicas 8 --json
```

`--strict` 时若存在被阻断（`skip`）的请求，CLI 以退出码 1 结束，便于 CI 门禁。
`acceptance` 子命令在任一量化门禁失败时以退出码 1 结束。

## 事务重放验收

`npm run acceptance` 会构造一份已乱序的 108 事件/28 事务场景（`--replicas` 可调整副本数），
其中每个副本包含：

- 两个按相反顺序访问同一组账户的写事务，形成等待图死锁；
- 长持有锁与短锁等待事务，触发 `1205` 锁等待超时后整事务重试；
- 一个首条写语句前发生 `ECONNRESET` 的连接故障，重连后从头重试事务；
- 两个 `REPEATABLE READ` 只读事务和自动提交只读查询，验证读池隔离。

验收同时运行两套同负载模拟：

- `transactionAwareReplay`：使用 `planReplay` 的事务钉连接、读写池分离和恢复顺序；
- `reference`：按原始 `sessionId` 建立会话连接，作为原环境基线。

报告 `comparison` 给出死锁增量、吞吐 TPS 下降、虚拟完成时间、重试/超时/连接故障数；
`checks[]` 对以下门禁逐项判定：

- 计划语义零违规：事务不跨连接、队列顺序等于捕获顺序、只读/读写池不混；
- 所有事务在重试后提交，终端失败数为 0；
- 死锁增加量不超过 `max(1, ceil(基线死锁 × 10%))`；
- 相对原始会话基线的吞吐下降不超过 10%；
- 连接数不超过 `resourceBudget.maxConnections`（默认夹具为 32，4 副本实际分配 28）；
- 进程 RSS 不超过 `resourceBudget.maxRssMb`（默认 256 MB）；
- 故意按原始乱序轮询到 3 个混合连接的退化拓扑必须被 `validateReplayPlan` 拒绝。

4 副本默认场景的确定性结果为：基线/修正重放均为 4 次死锁、8 次锁超时恢复、
4 次连接故障恢复、16 次整事务重试，吞吐下降 0%，28/32 连接预算。

库 API 也可直接组合使用：

```js
import { planReplay, validateReplayPlan, simulateReplay, runAcceptance } from './src/index.js';

const plan = planReplay(trace);
const validation = validateReplayPlan(plan);
const simulation = simulateReplay(plan, { seed: 20261209, chaos: trace.chaos });
const report = runAcceptance({ replicas: 4 });
```

## Trace 格式

顶层是一个 JSON 对象，核心字段为 `events` 数组；事件可以乱序传入，规划器按
`seq`（缺失率高时回退到 `ts` 时间戳，再回退到数组下标）稳定排序。

| 字段 | 说明 |
| --- | --- |
| `events[].seq` | 全局单调序列号，排序与顺序恢复的主依据 |
| `events[].ts` | ISO 字符串或毫秒时间戳（无 `seq` 时使用） |
| `events[].requestId` / `id` | 请求稳定标识 |
| `events[].type` | `query`、`transaction_start`、`transaction_end`、`failure` |
| `events[].sql` | 内联 SQL 文本（与 `fingerprint` 至少有一个，除非是边界/失败事件） |
| `events[].fingerprint` | SQL 指纹；可通过 `--registry` 或 `trace.fingerprintRegistry` 映射到 SQL |
| `events[].params` | 绑定参数，数组或对象，用于参数画像与漂移检测 |
| `events[].txnId` | 事务标识；同一 `txnId` 的事件被归组并保持原始顺序 |
| `events[].sessionId` | 原始会话；无 `txnId` 时用于把边界内语句推断挂到事务 |
| `events[].isolation` | `READ UNCOMMITTED` / `READ COMMITTED` / `REPEATABLE READ` / `SERIALIZABLE`（支持 `RC`/`RR` 等别名，也可从 `SET TRANSACTION ISOLATION LEVEL` 解析） |
| `events[].readonly` | 事务显式只读标志；`BEGIN READ ONLY` / `READ WRITE` 也会被解析 |
| `events[].endKind` | 边界结束类型：`commit` / `rollback` |
| `events[].status` / `events[].error` | `ok` 或错误结果，`error.code` / `sqlState` / `message` |
| `events[].refRequestId` / `refSeq` | 独立失败事件对请求的关联 |
| `sampling.rate` | 采样率（如 `0.25`）；小于 1 会产生 `SAMPLING_BIAS` 标记并给出放大倍数 |
| `parameterBaseline` | 生产参数分布基线，按指纹给出 `[{ params, share }]`，用于漂移检测 |

完整示例见 [`examples/workload-trace.json`](examples/workload-trace.json)。

## 连接分配规则

1. **池分离**：普通 `SELECT`/`SHOW`/`EXPLAIN` 路由到 `read` 池；`INSERT/UPDATE/DELETE/DDL`、
   `SELECT ... FOR UPDATE/FOR SHARE` 路由到 `write` 池；只读事务整体固定到读池，
   读写事务（含写语句、锁读或显式 `readonly:false`）固定到写池。
   若 trace 把一个含写语句/锁读/DDL 的事务显式标成 `readonly:true`（标签与实际语句矛盾），
   实际语句种类优先，整个事务仍固定到写池，并产生 `READONLY_MODE_CONFLICT` 标记；
   `validateReplayPlan` 还会对任何把写/锁读语句放到读池连接的计划报 `WRITE_ON_READ_POOL`。
2. **事务钉连接**：每个事务是一个不可拆分的分配单元，其 `BEGIN → 语句… → COMMIT/ROLLBACK`
   全部落在同一连接，且 `requestOrder` 按原始顺序排列。
3. **交织即并发**：以排序后的序号区间 `[firstOrder, lastOrder]` 作为单元跨度，
   对每个池做区间着色（贪心区间划分）：跨度重叠的单元分配不同连接，
   不重叠（严格先后）的单元复用同一连接。因此乱序/交织 trace 会得到最少必要连接数，
   顺序执行的事务可复用连接。
4. 被标记为不可执行（缺 SQL / 指纹无法解析）的独立请求不分配连接；
   事务内被跳过的请求仍保留在连接的 `requestOrder` 中，执行器应使用 `executableOrder`。

**缺失边界恢复**：规划器不会只在元数据中推断事务，而是把恢复出的边界变成计划中的可执行请求：

- 只有 `txnId` 语句、没有任何边界事件时，在首条语句前插入合成 `BEGIN`，在末条语句后插入合成 `COMMIT`；
- 有 `BEGIN` 但没有 `COMMIT/ROLLBACK` 时，在末条成员后插入合成 `ROLLBACK`，避免事务和锁跨重放阶段残留；
- 有结束边界但缺少 `BEGIN` 时，在结束请求前插入合成 `BEGIN`。

合成请求带 `syntheticBoundary: true` 与 `sqlSource: "synthetic-boundary"`，进入对应连接的
`requestOrder`/`executableOrder`，并产生 `TXN_BOUNDARY_SYNTHESIZED` 标记。模拟器按事务首次进入队列
成员计算尝试代次；死锁、锁超时或连接故障后始终从该事务的第一个队列成员（通常是合成 `BEGIN`）
整事务重试，且重试次数严格受 `maxRetries` 限制。

输出 `plan.connections[]` 包含 `connectionId`、`pool`、`txnIds`、`requestOrder`、
`executableOrder` 与 `expectedFaults`；`plan.requests[]` 每个请求带 `kind`、`route`、
`pool`、`connectionId`、`positionInTxn`、`replay.allowed/action/reasons`、
`expectedOutcome`、`postAbort` 与 `markerCodes`。

## 风险标记

所有标记在 `plan.markers[]`，并按 `code` 汇总到 `plan.summary.markers.byCode`。
主要代码：

- `TRACE_REORDERED` / `DUPLICATE_SEQ`：输入乱序已重排 / 序列号重复；
- `SAMPLING_BIAS` / `SAMPLED_EVENT` / `TXN_EVENT_GAP`：采样率偏差、显式采样事件、
  事务内 `txnSeq` 缺口；
- `MISSING_SQL` / `FINGERPRINT_NOT_RESOLVED`：缺失 SQL 或指纹无注册表映射（请求阻断）；
- `PARAMETER_DISTRIBUTION_SHIFT` / `PARAMETER_HOT_SKEW`：相对基线的分布漂移（总变差阈值默认 0.2）
  与热参数倾斜（默认 ≥5 次且最高占比 ≥0.8）；
- `LOCKING_READ` / `DDL_IMPLICIT_COMMIT` / `UNKNOWN_SQL_KIND`：锁读路由写池、
  DDL 隐式提交、无法分类语句保守路由；
- `TXN_UNCLOSED` / `TXN_END_WITHOUT_BEGIN` / `TXN_BEGIN_WHILE_OPEN` / `TXN_BOUNDARY_INFERRED` /
  `TXN_BOUNDARY_SYNTHESIZED` /
  `UNKNOWN_ISOLATION_LEVEL` / `READONLY_MODE_CONFLICT`：事务边界与隔离级别异常，
  以及只读标记与实际写/锁读语句矛盾（保守路由写池）；
- `FAILURE_RECORDED` / `TXN_ABORTING_FAILURE` / `ORPHAN_FAILURE` / `CONNECTION_FAILURE`：
  失败关联、可能中止事务的死锁/序列化失败（如 MySQL 1213、SQLSTATE 40001/40P01/25P02）、
  无法关联的失败与连接级故障。

## 测试

```bash
node --test
```

覆盖内容（[`test/`](test)）：

- `test/planner.test.js`：乱序 trace 重排与事务内顺序恢复；交织事务分配不同连接、
  顺序事务复用连接；只读查询/只读事务路由读池、写与锁读路由写池；
  采样偏差与事务缺口；缺失 SQL/未解析指纹阻断；参数漂移与热倾斜；
  失败事件关联与事务中止传播；隔离级别别名与未知值。
- `test/replay-simulator.test.js`：4 副本量化门禁；单副本死锁/超时/连接故障的确定性恢复；
  录制的 MySQL 1213 死锁触发整事务重试；`SET` 后占位符到 `WHERE` 锁键的映射。
- `test/pool-safety.test.js`：只读标记与写语句矛盾时强制写池、校验器拒绝写请求上读池连接、
  非夹具的乱序死锁+超时场景整事务重试恢复、只读流量与写流量连接隔离。
- `test/transaction-boundaries.test.js`：只有 `txnId` 的乱序 trace 合成 `BEGIN/COMMIT` 并释放复用锁、
  有 `BEGIN` 无结束时合成 `ROLLBACK`、无显式 `BEGIN` 的计划仍按 `maxRetries` 终止、
  30 组随机乱序边界缺失 trace 的不变量与全事务恢复。
- `test/acceptance-cli.test.js`：`src/cli.js acceptance --json` 与 `scripts/acceptance.mjs` 端到端退出码和报告。
- `test/cli.test.js`：CLI 对示例 trace 的端到端输出、`--strict` 退出码、帮助文本。
- `test/no-database.test.js`：扫描 `src/`，禁止数据库驱动与 socket 连接 API；
  校验 `package.json` 测试脚本与零依赖。
- `test/readme.test.js`：校验 README 包含不连接数据库声明与 `node --test` 说明。

## 目录

```
src/
  cli.js          # 命令行入口（只读文件、只写 JSON 规划）
  planner.js      # 编排：排序、建请求、事务重建、失败/采样、汇总
  trace.js        # 事件排序与时间/序号解析
  classify.js     # SQL/指纹分类、隔离级别规范化、控制语句合成
  parameters.js   # 参数画像、基线对比、漂移/倾斜检测
  allocate.js    # 读写池分离与区间着色连接分配
  lock-keys.js   # 从 SQL/参数/显式 hints 提取行锁或表锁资源
  plan-validator.js # 事务钉连接、顺序、池分离和区间重叠校验
  replay-simulator.js # 虚拟时钟锁管理器、等待图死锁、超时、重试
  acceptance-fixture.js # 乱序多副本场景、原始会话基线、退化混合拓扑
  acceptance.js  # 门禁编排、指标对比和文本/JSON 报告
  markers.js      # 标记代码与收集/汇总
  index.js         # 库 API 导出
scripts/
  acceptance.mjs # npm run acceptance 入口
examples/workload-trace.json
test/*.test.js
```

## 非目标

- 不连接测试数据库，不内置数据库驱动，也不发起真实网络请求；
  `replay-simulator.js` 使用确定性虚拟时间和锁模型验证重放策略，不等同于真实数据库压测。
- 锁等待时长来自 trace 的 `durationMs` 或保守默认服务时间；模拟器用于回归事务语义和
  相对门禁，不预测特定数据库版本的真实 P99 延迟。
- 真实 SQL 结果集对账仍由外部执行器完成；执行器消费 `plan.connections` 与
  `plan.requests`，按 `executableOrder` 在对应连接上执行并对照 `expectedOutcome`，
  并应在死锁、锁超时或连接错误后从 `BEGIN` 重新执行整个事务。
