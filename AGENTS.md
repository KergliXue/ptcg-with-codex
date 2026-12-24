# 本机练牌

当用户要求对练时，先看 `practice/README.md`。在仓库根目录运行 `bun practice/seat.mjs view` 接入对手席。没有 Bun 命令时可将 `bun` 替换为 `npx.cmd bun@1.3.14`。服务未启动时运行 `bun practice/server.mjs` 并保持运行，让玩家在浏览器开局。

对局中只使用 seat.mjs 提供的视角和操作，不读取存档、玩家页面或玩家接口。先处理 question，再根据 myTurn 决策。轮到玩家时用 `bun practice/seat.mjs wait 120` 等待，超时后按对话状态继续等待或提示用户说「到你了」。不要代玩家选牌、认输或重置对局。

终局后用 `bun practice/seat.mjs review` 和指定回合的明细复盘。按玩家当时已知的信息解释关键选择、可行替代路线和代价。
