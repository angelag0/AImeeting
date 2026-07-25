// permission.js — 麥克風權限備援頁
// popup 裡的權限詢問視窗有時不會出現（popup 一失焦就關閉），
// 這個完整分頁是穩定取得權限的官方建議做法。

document.getElementById('grantBtn').addEventListener('click', async () => {
  const ok = document.getElementById('okMsg');
  const fail = document.getElementById('failMsg');
  ok.classList.remove('show');
  fail.classList.remove('show');

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(t => t.stop());
    ok.classList.add('show');
  } catch (e) {
    fail.textContent = '❌ 授權失敗（' + e.name + '）。若之前按過「封鎖」，請點網址列左邊的鎖頭/設定圖示，把麥克風改成「允許」，再按一次上面的按鈕。';
    fail.classList.add('show');
  }
});
