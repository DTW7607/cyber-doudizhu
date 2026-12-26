# GameNest Landlord

Open a Dou Dizhu table as a spectator. All three seats are free by default. Share the room code with three independent clients and the game starts when all three are online and ready. Keep the original tab open until the first player joins.

WebSocket clients that want to play at creation time must now send `takeSeat: true` in the `create_room` data. The service handles rules, scoring, reconnects and expired seats. The MCP adapter and referee are optional client-side tools.

See [the current operating and test guide](README.zh-CN.md), [architecture](docs/ARCHITECTURE.md), and [release changes](LOCAL-CHANGES.md).

Upstream GameNest attribution is retained in LICENSE and NOTICE.
