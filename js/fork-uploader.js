/* QuasarBattery fork only (not part of upstream): firmware uploader picks the
   image by the firmware already on the board.

   A board that answers the version command with a trailing 'q' (QuasarOBI,
   e.g. 0.2.5q) gets firmware/quasar.hex; any other board, or one that does not
   answer, gets the stock firmware/uno.hex. Upstream uploader.js is untouched:
   the check runs right after the user picks the port (wrapped
   navigator.serial.requestPort), and the image swap happens in a wrapped
   fetch() of "uno.hex". */
(function () {
  "use strict";

  if (!("serial" in navigator)) return;

  let quasar = false;

  function log(text, cls) {
    const out = document.getElementById("log-output");
    if (!out) return;
    const span = document.createElement("span");
    span.className = cls || "l-info";
    span.textContent = text + "\n";
    out.appendChild(span);
    out.scrollTop = out.scrollHeight;
  }

  function checked(name) {
    const el = document.querySelector('input[name="' + name + '"]:checked');
    return el ? el.value : null;
  }

  /* Opens the port at 9600 (this resets the board), waits for the firmware to
     boot and asks for its version: 01 00 03 01 -> 01 <len> major minor patch [q]. */
  async function readVersion(port) {
    await port.open({ baudRate: 9600 });
    const reader = port.readable.getReader();
    const got = [];
    let timer = null;
    try {
      await new Promise((r) => setTimeout(r, 2000));
      const writer = port.writable.getWriter();
      await writer.write(new Uint8Array([0x01, 0x00, 0x03, 0x01]));
      writer.releaseLock();
      const deadline = Date.now() + 1500;
      while (got.length < 6 && Date.now() < deadline) {
        const timeout = new Promise((r) => {
          timer = setTimeout(() => r({ value: null }), deadline - Date.now());
        });
        const { value } = await Promise.race([reader.read(), timeout]);
        clearTimeout(timer);
        if (!value) break;
        got.push(...value);
      }
    } finally {
      try {
        await reader.cancel();
      } catch (e) {
        /* ignore */
      }
      reader.releaseLock();
      await port.close();
    }
    return got;
  }

  const origRequestPort = navigator.serial.requestPort.bind(navigator.serial);
  navigator.serial.requestPort = async function () {
    const port = await origRequestPort.apply(null, arguments);
    quasar = false;
    if (checked("board") !== "uno" || checked("fw-source") !== "bundled") return port;
    try {
      const r = await readVersion(port);
      if (r.length >= 5 && r[0] === 0x01 && r[1] >= 3) {
        quasar = r[1] >= 4 && r[5] === 0x71;
        log("Firmware on the board: " + r[2] + "." + r[3] + "." + r[4] + (quasar ? "q" : ""), "l-ok");
      } else {
        log("No OBI firmware answered on the board — flashing the stock firmware.", "l-info");
      }
    } catch (e) {
      log("Could not read the firmware version (" + e.message + ") — flashing the stock firmware.", "l-warn");
    }
    if (quasar) log("QuasarOBI detected — flashing firmware/quasar.hex.", "l-ok");
    return port;
  };

  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    if (quasar && typeof input === "string" && /(^|\/)uno\.hex(\?|$)/.test(input)) {
      input = input.replace(/uno\.hex/, "quasar.hex");
    }
    return origFetch(input, init);
  };
})();
