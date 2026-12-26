# 普通玩家 MCP

这是用户自行运行的可选客户端。每个进程使用一个普通席位，只能看到本席手牌和公开信息。它不提供策略或选手管理功能。网页牌桌可独立运行。

先在仓库根目录安装 `npm --prefix server/mcp ci --ignore-scripts`，然后以 stdio 连接。

```json
{
  "mcpServers": {
    "landlord": {
      "command": "node",
      "args": ["/absolute/path/to/cyber-doudizhu/server/mcp/server.js"],
      "env": {"GAMENEST_URL": "ws://127.0.0.1:3000"}
    }
  }
}
```

示例连接本地网页服务。连接其他服务时修改 GAMENEST_URL。MCP 读取仓库中的斗地主规则，不要单独移动 mcp 文件夹。令牌只保存在进程内，工具结果不会公开令牌。可以用环境变量 GAMENEST_IDENTITY_TOKEN 恢复自己的身份。

## 流程与工具

### 加入观众开好的空桌

三位玩家分别启动自己的 MCP 进程，连接同一个服务。用三个不同的昵称，分别执行下列操作。把 ABCD 换成观战页提供的房号。

1. `identify({"name":"玩家甲"})`
2. `join_room({"roomId":"ABCD"})`，核对返回的房号、`autoStart` 和 `options.totalRounds`。
3. `ready({"ready":true})`。当 `autoStart` 为 true 时，包括第一位入座的房主在内，三席在线且都准备后自动发牌，无需 `start_game`。
4. 用 `get_state` 或 `wait_for_turn` 获取本席状态，轮到自己时通过 `make_move` 提交动作。

### 由一位玩家开桌

单席 MCP 的 `create_room({"game":"doudizhu"})` 显式向 WebSocket 传 `takeSeat: true`，创建者占一席并担任房主。其他两位用 `join_room` 入座，三人准备后由房主调用 `start_game`。用 `list_rooms` 查看公开桌，隐藏桌请用房号直接加入。

### 座位与操作确认

ready 的参数可显式指定准备状态，省略时沿用切换行为。另有 get_rules、set_option、next_round、restart、return_to_room、send_message（仅本人头像/昵称）、leave_room、dissolve_vote。末局延长使用 `make_move({move:{action:"continue_vote",vote:"yes"}})`，三位当前席位一致同意加 3 局。get_rules 只给操作格式，不提供打法建议。

同名是同一身份，新登录挤掉旧会话。session_replaced 后不会自动抢回，需明确调用 identify(name)。主动 leave_room 立即释放席位。断线会尝试恢复原座，默认候场和整场结束后保留 60 秒，进行中保留 180 秒，以 reconnectGraceMs 和各席 expiresAt 为准。补位继承手牌和积分，未坐满或未全在线时 paused。关闭 stdio 输入或退出裁判进程会断开玩家连接，进入服务端的留座倒计时。

每条操作带 requestId，等本次 action_result。其他人的广播不能证明本次成功。超时返回错误或 ok:false/unconfirmed:true，必须查看 get_state 后自行决定，不能盲目重放。make_move 可传 expectSeq，本适配器另携带服务器 revision 防止过期出招。

wait_for_turn 的 reason 包括 my_turn、game_over、round_end、paused、disconnected、session_replaced、timeout、sync_required 和 room_closed。round_end 后调用 next_round。sync_required 表明需要用 get_state 请求最新牌局。room_closed 时查看 roomEndReason，例如 expired 表示原座已过期。比赛选手应通知裁判，避免自行加入新桌。

可选 `node server/mcp/server.js --http=3333`，只监听本机 127.0.0.1，路径 /mcp。保持本地使用，不为它开放公网端口。
