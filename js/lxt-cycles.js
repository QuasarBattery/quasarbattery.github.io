/* QuasarBattery fork only (not part of upstream): "Reset charge count" button
   and a working "Reset battery message" (unlock) for the LXT module, both only
   with the QuasarOBI reader firmware.

   Kept out of the upstream files so nightly upstream merges stay conflict-free:
   the button is injected into the LXT widget by wrapping its createWidget(),
   and the raw serial connection is taken from SerialConnection.start().

   QuasarOBI firmware commands (stock ArduinoOBI answers both with "cmd 00"):
     40          -> 'Q' 'B' <protocol> 00   identify
     41 + 32 B   -> <status> <detail>       write the battery message: test mode,
                                            CC F0 00 arm, 33 0F 00, 33 55 A5, exit,
                                            all with EN held high. */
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

  /* ---- version suffix: QuasarOBI answers the version command with 4 bytes,
     "0.2.5" + 'q'. Upstream reads 3; the 4th byte is consumed here so it does
     not linger in the buffer. It is not shown: the page displays 0.2.5. ---- */
  const origRead = SerialConnection.prototype.read;
  SerialConnection.prototype.read = async function (n) {
    const r = await origRead.apply(this, arguments);
    if (n === 5 && r.length === 5 && r[0] === 0x01 && r[1] === 4) {
      await origRead.call(this, 1, 500);
    }
    return r;
  };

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

  /* ---- QuasarOBI firmware ---- */
  async function isQuasarFirmware() {
    conn.clear();
    await send(0x40, [], 4);
    const r = await conn.read(6, 1500); /* stock firmware sends only 40 00 */
    debug.recv("<< " + hexDump(r));
    await sleep(50);
    conn.clear();
    return r.length === 6 && r[0] === 0x40 && r[1] === 4 && r[2] === 0x51 && r[3] === 0x42 && r[4] >= 1;
  }

  const WRITE_ERRORS = {
    1: "The reader rejected the new battery message",
    2: "Test mode was not confirmed",
    3: "The battery did not return its message to the arm command",
  };

  /* Returns false if the message was stored but the BMS did not confirm
     leaving test mode (status 4). A BL1850B answers so after every store
     (04 FF), even with the firmware's three exit attempts; a later exit is
     confirmed. The callers read the message back, so status 4 is not an error. */
  async function writeMessage(msg) {
    conn.clear();
    await send(0x41, Array.from(msg), 2);
    const r = await conn.read(4, 8000);
    debug.recv("<< " + hexDump(r));
    if (r.length !== 4 || r[0] !== 0x41 || r[1] !== 2) {
      throw new Error("No valid response from the reader (command 41)");
    }
    if (r[2] === 4) {
      debug.info("Leaving test mode after the write was not confirmed (" + hexDump(r.slice(2)) + ")");
      return false;
    }
    if (r[2] !== 0) {
      throw new Error((WRITE_ERRORS[r[2]] || "Write failed") + " (" + hexDump(r.slice(2)) + ")");
    }
    return true;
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
      const exited = await writeMessage(msg);
      await sleep(3500);
      if (!exited) await request(0xcc, [0xd9, 0xff, 0xff], 1); /* leave test mode again */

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

  /* ---- "Reset battery message": unlock as PocketOBI does (unlock.cpp) ----
     Clear the charger-lock nibble 34 and the failure code (nibble 40),
     recompute the checksums, write the message (0x41), let the BMS commit it
     (EN low for a while), then clear the internal error register (test mode,
     33 DA 04, exit). PocketOBI leaves the failure code; a BL1850B kept code 3
     until it was written as 0 and DA 04 followed. Code 15 (capacity below
     70 % of rated) is a real state of the pack and is kept. */
  function repairedMessage(msg) {
    const d = Uint8Array.from(msg);
    setNyb(d, 34, 0);
    if (nyb(d, 40) !== 15) setNyb(d, 40, 0);
    for (const [at, a, b] of SUMS) setNyb(d, at, nybSum(d, a, b));
    return d;
  }

  async function resetMessage(button, widget) {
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
      const fixed = repairedMessage(a.msg);
      const oldHex = hexDump(a.msg);
      if (same(fixed, a.msg)) {
        modal("Reset battery message", "The battery message is already valid: no charger lock, no failure code to clear and all checksums correct. Nothing was written.");
        return;
      }
      const ok = await confirmDialog(
        "Reset battery message",
        "The charger lock and the failure code (except 15, capacity below 70 %) will be cleared and the checksums recomputed. Current battery message (save it):\n" +
          oldHex + "\n\nNew battery message:\n" + hexDump(fixed) + "\n\nDo not remove the battery during the write.",
        "Write"
      );
      if (!ok) return;
      debug.info("Battery message before reset: " + oldHex);

      await writeMessage(fixed); /* an unconfirmed exit (status 4) is fine: test mode is left below */
      await sleep(3500); /* EN low: the BMS commits the message */
      await request(0x33, [0xd9, 0x96, 0xa5], 9);
      await request(0x33, [0xda, 0x04], 9);
      await request(0xcc, [0xd9, 0xff, 0xff], 1);
      await sleep(500);

      const c = await readMessage();
      if (!same(c.rom, a.rom) || !sumsOk(c.msg) || nyb(c.msg, 34) !== 0 || nyb(c.msg, 40) !== nyb(fixed, 40)) {
        modal(
          "Data Error",
          "The battery message was not reset. Battery message now:\n" + hexDump(c.msg) +
            "\n\nBefore:\n" + oldHex
        );
        return;
      }
      toast("Battery message reset");
      if (widget) await widget.readBattery();
    } catch (e) {
      modal("Connection Error", "Lost communication while resetting battery message:\n\n" + e.message);
    } finally {
      button.disabled = false;
    }
  }

  /* Can this pack be written (charge count, unlock)? Same rule as PocketOBI:
     a standard frame and an ASCII model; not the old F0513 BMS (model all FF)
     and not a 4-cell 14.4 V pack (BL14xx, read-only in PocketOBI, #28). */
  async function packWritable() {
    const model = await request(0xcc, [0xdc, 0x0c], 16);
    if (model.every((b) => b === 0xff)) return false;
    const name = String.fromCharCode(...model.slice(0, 7));
    if (!/^BL\d/.test(name) || name.startsWith("BL14")) return false;
    const m = await readMessage();
    return !m.rom.every((b) => b === 0xff);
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
    button.style.display = "none"; /* shown only for the QuasarOBI firmware; tool.css sets display: block */
    button.textContent = "Reset charge count";
    after.insertAdjacentElement("afterend", button);
    button.addEventListener("click", () => resetCycles(button, widget));

    /* Replace the upstream "Reset battery message" handler (Not Implemented):
       a clone has no listeners. Stock firmware keeps the upstream message. */
    let ours = false;
    const oldMsgButton = container.querySelector('[data-action="reset-message"]');
    let msgButton = null;
    if (oldMsgButton) {
      msgButton = oldMsgButton.cloneNode(true);
      msgButton.style.display = "none"; /* shown only for QuasarOBI and a writable pack */
      oldMsgButton.replaceWith(msgButton);
      msgButton.addEventListener("click", () => {
        if (ours) resetMessage(msgButton, widget);
      });
    }

    const origRead = widget.readBattery;
    widget.readBattery = async function () {
      const ok = await origRead.apply(this, arguments);
      ours = false;
      if (ok && live()) {
        try {
          ours = (await isQuasarFirmware()) && (await packWritable());
        } catch (e) {
          debug.error("Firmware check failed: " + e.message);
        }
      }
      for (const b of [button, msgButton]) {
        if (!b) continue;
        b.style.display = ours ? "" : "none";
        b.disabled = !ours;
      }
      return ok;
    };
    return widget;
  };
})();
