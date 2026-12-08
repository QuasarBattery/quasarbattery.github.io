/* QuasarBattery fork only (not part of upstream): "Reset charge count" button
   for the LXT module.

   Kept out of the upstream files so nightly upstream merges stay conflict-free:
   the button is injected into the LXT widget by wrapping its createWidget(),
   and the raw serial connection is taken from SerialConnection.start().

   Write order (synrais; verified on BL1815N and BL1830B, see the lxt_emulator
   docs): CC D9 96 A5 (test mode) -> CC F0 00 (arm, returns the message) ->
   33 0F 00 + 32 bytes -> 33 55 A5 (store) -> CC D9 FF FF (exit).
   Both the arm step and a short EN pause are required: ArduinoOBI drops EN
   between USB frames until the next frame has arrived, so frame i is sent as
   soon as the responses up to frame i-2 are in. The store frame goes out only
   after the arm response has been checked. */
(function () {
  "use strict";

  const { debug, hexDump, modal, toast, sleep, SerialConnection } = OBI.util;

  /* ---- raw serial: ArduinoOBI frames 01 len rsp_len cmd data / cmd rsp_len data ---- */
  let conn = null;
  const origStart = SerialConnection.prototype.start;
  SerialConnection.prototype.start = function () {
    conn = this;
    return origStart.apply(this, arguments);
  };

  const live = () => conn && !conn.closed;

  async function send(cmd, data, rspLen) {
    const frame = [0x01, data.length, rspLen, cmd].concat(data);
    debug.send(">> " + hexDump([cmd].concat(data)));
    await conn.write(frame);
  }

  async function recv(cmd, rspLen) {
    const r = await conn.read(rspLen + 2, 3000);
    debug.recv("<< " + hexDump(r));
    if (r.length !== rspLen + 2 || r[0] !== cmd || r[1] !== rspLen) {
      throw new Error("No valid response from the reader (command " + cmd.toString(16).toUpperCase() + ")");
    }
    return r.slice(2);
  }

  async function request(cmd, data, rspLen) {
    conn.clear();
    await send(cmd, data, rspLen);
    return recv(cmd, rspLen);
  }

  /* ---- the 32-byte battery message: nibble n = byte n>>1, odd n = high nibble ---- */
  const nyb = (d, n) => (n & 1 ? d[n >> 1] >> 4 : d[n >> 1] & 0x0f);
  function setNyb(d, n, v) {
    const i = n >> 1;
    d[i] = n & 1 ? (d[i] & 0x0f) | ((v & 0x0f) << 4) : (d[i] & 0xf0) | (v & 0x0f);
  }
  function nybSum(d, a, b) {
    let s = 0;
    for (let i = a; i <= b; i++) s += nyb(d, i);
    return s & 0x0f;
  }
  const SUMS = [[41, 0, 15], [42, 16, 31], [43, 32, 40], [62, 44, 47], [63, 48, 61]];
  const sumsOk = (d) => SUMS.every(([at, a, b]) => nyb(d, at) === nybSum(d, a, b));
  const getCycles = (d) =>
    ((nyb(d, 52) & 1) << 12) | (nyb(d, 53) << 8) | (nyb(d, 54) << 4) | nyb(d, 55);
  function setCycles(d, n) {
    setNyb(d, 52, (nyb(d, 52) & 0x0e) | ((n >> 12) & 1));
    setNyb(d, 53, n >> 8);
    setNyb(d, 54, n >> 4);
    setNyb(d, 55, n);
    setNyb(d, 63, nybSum(d, 48, 61)); /* the count is covered only by this checksum */
  }

  async function readMessage() {
    const r = await request(0x33, [0xaa, 0x00], 40);
    return { rom: r.slice(0, 8), msg: r.slice(8, 40) };
  }
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  /* ---- confirmation dialog (upstream modal() has only OK) ---- */
  function confirmDialog(title, message, okLabel) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay";
      overlay.innerHTML =
        '<div class="modal" role="dialog" aria-modal="true"><h3></h3><p></p>' +
        "<div class='modal-actions'><button data-r='0'>Cancel</button>" +
        "<button class='danger' data-r='1'></button></div></div>";
      overlay.querySelector("h3").textContent = title;
      overlay.querySelector("p").textContent = message;
      overlay.querySelector("[data-r='1']").textContent = okLabel;
      const close = (v) => {
        overlay.remove();
        resolve(v);
      };
      overlay.querySelectorAll("button").forEach((b) =>
        b.addEventListener("click", () => close(b.dataset.r === "1"))
      );
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) close(false);
      });
      document.body.appendChild(overlay);
    });
  }

  /* ---- write ---- */
  async function writeMessage(msg, expect) {
    const TM_OFF = [0xcc, [0xd9, 0xff, 0xff], 1];
    const steps = [
      ["tm", [0xcc, [0xd9, 0x96, 0xa5], 1]],
      ["arm", [0xcc, [0xf0, 0x00], 32]],
      ["write", [0x33, [0x0f, 0x00].concat(Array.from(msg)), 0]],
      ["store", [0x33, [0x55, 0xa5], 0]],
      ["exit", TM_OFF],
    ];
    let sent = 0;
    let got = 0;
    let inTestMode = false;

    async function receive() {
      const [name, [cmd, , rspLen]] = steps[got++]; /* counted even if it times out */
      const r = await recv(cmd, rspLen);
      if (name === "tm") {
        inTestMode = true;
        if (!same(r, [0x06])) throw new Error("Test mode was not confirmed (" + hexDump(r) + ")");
      } else if (name === "arm") {
        if (r.every((b) => b === 0xff) || !same(r.slice(0, 8), expect.slice(0, 8)) || !sumsOk(r)) {
          throw new Error("The battery did not return its message to the arm command");
        }
      } else if (name === "exit") {
        inTestMode = false;
      }
    }

    conn.clear();
    try {
      for (let i = 0; i < steps.length; i++) {
        while (got < i - 1) await receive();
        await send(...steps[i][1]);
        sent++;
      }
      while (got < steps.length) await receive();
    } catch (e) {
      /* Collect the responses still pending, then leave test mode. The store
         frame is never sent once the arm check has failed. */
      try {
        while (got < sent) {
          try {
            await receive();
          } catch (e2) {
            if (!live()) throw e2;
          }
        }
        if (inTestMode && sent < steps.length) await request(...TM_OFF);
      } catch (e3) {
        debug.error("Could not leave test mode: " + e3.message);
      }
      throw e;
    }
  }

  async function resetCycles(button, widget) {
    if (!live()) {
      modal("Error", "Serial port is not open. Please connect to the Arduino first.");
      return;
    }
    button.disabled = true;
    try {
      const model = await request(0xcc, [0xdc, 0x0c], 16);
      if (model.every((b) => b === 0xff)) {
        modal("Limited", "This model only supports diagnostics");
        return;
      }
      const a = await readMessage();
      const b = await readMessage();
      if (!same(a.rom, b.rom) || !same(a.msg, b.msg) || a.rom.every((x) => x === 0xff)) {
        modal("Data Error", "The battery message differs between two reads. Reinsert the battery and read it again.");
        return;
      }
      if (!sumsOk(a.msg)) {
        modal("Data Error", "The battery message checksums are invalid. The charge count was not changed.");
        return;
      }
      const cycles = getCycles(a.msg);
      const oldHex = hexDump(a.msg);
      const ok = await confirmDialog(
        "Reset charge count",
        "Charge count: " + cycles + " → 0.\n\nCurrent battery message (save it to restore the count):\n" +
          oldHex + "\n\nDo not remove the battery during the write.",
        "Reset to 0"
      );
      if (!ok) return;
      debug.info("Battery message before reset: " + oldHex);

      const msg = Uint8Array.from(a.msg);
      setCycles(msg, 0);
      await writeMessage(msg, a.msg);
      await sleep(3500);

      const c = await readMessage();
      if (!same(c.rom, a.rom) || !sumsOk(c.msg) || getCycles(c.msg) !== 0) {
        modal(
          "Data Error",
          "The charge count was not reset. Battery message now:\n" + hexDump(c.msg) +
            "\n\nBefore:\n" + oldHex
        );
        return;
      }
      toast("Charge count reset to 0");
      if (widget) await widget.readBattery();
    } catch (e) {
      modal("Connection Error", "Lost communication while resetting the charge count:\n\n" + e.message);
    } finally {
      button.disabled = false;
    }
  }

  /* ---- inject the button into the LXT widget ---- */
  const lxt = OBI.modules["lxt"];
  const origCreate = lxt.createWidget;
  lxt.createWidget = function (container) {
    const widget = origCreate.apply(this, arguments);
    const after = container.querySelector('[data-action="reset-errors"]');
    if (!after) return widget;
    const button = document.createElement("button");
    button.dataset.action = "reset-cycles";
    button.disabled = true;
    button.textContent = "Reset charge count";
    after.insertAdjacentElement("afterend", button);
    button.addEventListener("click", () => resetCycles(button, widget));

    const origRead = widget.readBattery;
    widget.readBattery = async function () {
      const ok = await origRead.apply(this, arguments);
      if (ok) button.disabled = false;
      return ok;
    };
    return widget;
  };
})();
