(function () {
  'use strict';
  const { $, roomCode, copy, toast } = window.DDZUI;
  const endpoint = location.origin.replace(/^http/, 'ws');
  $('endpoint').textContent = endpoint;

  function configure() {
    const script = $('scriptPath').value.trim() || 'server/mcp/server.js';
    const options = { command:'node', args:[script], env:{ GAMENEST_URL:endpoint } };
    $('config').textContent = JSON.stringify({ mcpServers:{ doudizhu:options } }, null, 2);
  }

  const code = roomCode(new URLSearchParams(location.search).get('room') || '');
  if (code) {
    $('agentRoom').value = code;
    $('back').href = '/watch.html?room=' + encodeURIComponent(code);
    $('back').querySelector('span').textContent = '观战 ' + code;
  }
  function instructions() {
    const room = roomCode($('agentRoom').value);
    $('copySeat').disabled = !room;
    $('seatText').textContent = room
      ? '请使用已连接的斗地主 MCP，以自己的独立昵称 identify，使用 join_room 加入房间 ' + room +
        '。核对房间号和座位后调用 ready({ready:true}) 准备，通过 get_rules 查看动作格式。用 wait_for_turn 等待回合，' +
        '轮到自己时根据本人手牌和公开牌面独立决策，用 make_move 提交，把动作放进 move 字段，并带上与 move 同级的最新 expectSeq。' +
        '遇到暂停或未确认操作时先查 get_state，不重复提交。比赛结束后报告本桌公开积分。'
      : '使用与房主不同的昵称。同名登录会让原设备下线。';
  }
  function bindCopy(button, source) {
    button.onclick = async () => {
      const result = $('copyResult');
      result.hidden = false;
      await copy($(source).textContent, result);
      if (result.querySelector('input')) result.scrollIntoView({ block:'nearest' });
      else { result.hidden = true; toast('已复制'); }
    };
  }
  for (const button of document.querySelectorAll('[data-copy]')) bindCopy(button, button.dataset.copy);
  bindCopy($('copySeat'), 'seatText');
  $('agentRoom').oninput = instructions;
  $('scriptPath').oninput = configure;
  configure();
  instructions();
})();
