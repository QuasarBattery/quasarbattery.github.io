/* QuasarBattery fork only (not part of upstream): "Reset charge count" button
   and a working "Reset battery message" (unlock) for the LXT module, both only
   with the QuasarOBI reader firmware.

   Kept out of the upstream files so nightly upstream merges stay conflict-free:
   the button is injected into the LXT widget by wrapping its createWidget(),
   and the raw serial connection is taken from SerialConnection.start().

   QuasarOBI firmware commands (stock ArduinoOBI answers both with "cmd 00"):
     40          -> 'Q' 'B' <protocol> <revision>   identify
     41 + 32 B   -> <status> <detail>       write the battery message: test mode,
                                            CC F0 00 arm, 33 0F 00, 33 55 A5, exit,
                                            all with EN held high.

   Safety rules (docs/SPEC_LXT_SAFETY.md): one owner of the port for the whole
   operation; the battery is read again right after the confirmation; test mode
   is left only on a confirmed 06; the result is checked by reading the message
   back, and the user is told when the outcome is partial or unknown. */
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
  const alive = (c) => c && c === conn && !c.closed;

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

  /* Every request goes to one connection; if the page reconnected meanwhile,
     the operation stops instead of talking to the new port. */
  function check(c) {
    if (!alive(c)) throw new Error("Connection changed");
  }

  async function send(c, cmd, data, rspLen) {
    check(c);
    const frame = [0x01, data.length, rspLen, cmd].concat(data);
    debug.send(">> " + hexDump([cmd].concat(data)));
    await c.write(frame);
  }

  async function recv(c, cmd, rspLen, timeoutMs) {
    const r = await c.read(rspLen + 2, timeoutMs || 3000);
    debug.recv("<< " + hexDump(r));
    if (r.length !== rspLen + 2 || r[0] !== cmd || r[1] !== rspLen) {
      throw new Error("No valid response from the reader (command " + cmd.toString(16).toUpperCase() + ")");
    }
    return r.slice(2);
  }

  async function request(c, cmd, data, rspLen, timeoutMs) {
    check(c);
    c.clear();
    await send(c, cmd, data, rspLen);
    return recv(c, cmd, rspLen, timeoutMs);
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
  const sumOk = (d, k) => nyb(d, SUMS[k][0]) === nybSum(d, SUMS[k][1], SUMS[k][2]);
  const sumsOk = (d) => SUMS.every((_, k) => sumOk(d, k));
  const getCycles = (d) =>
    ((nyb(d, 52) & 1) << 12) | (nyb(d, 53) << 8) | (nyb(d, 54) << 4) | nyb(d, 55);
  function setCycles(d, n) {
    setNyb(d, 52, (nyb(d, 52) & 0x0e) | ((n >> 12) & 1));
    setNyb(d, 53, n >> 8);
    setNyb(d, 54, n >> 4);
    setNyb(d, 55, n);
    setNyb(d, 63, nybSum(d, 48, 61)); /* the count is covered only by this checksum */
  }

  /* Bytes the BMS rewrites by itself when it saves the message (8-9, 24), and
     the bytes holding the checksums and the failure code (20, 21, 31), which
     are checked separately. */
  const MASKED = new Set([8, 9, 24, 20, 21, 31]);
  const changedBytes = (expected, got) => {
    const out = [];
    for (let i = 0; i < 32; i++) if (expected[i] !== got[i] && !MASKED.has(i)) out.push(i);
    return out;
  };

  async function readMessage(c) {
    const r = await request(c, 0x33, [0xaa, 0x00], 40);
    return { rom: r.slice(0, 8), msg: r.slice(8, 40) };
  }
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const allAre = (a, v) => a.every((x) => x === v);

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
  async function isQuasarFirmware(c) {
    c.clear();
    await send(c, 0x40, [], 4);
    const r = await c.read(6, 1500); /* stock firmware sends only 40 00 */
    debug.recv("<< " + hexDump(r));
    await sleep(50);
    c.clear();
    return r.length === 6 && r[0] === 0x40 && r[1] === 4 && r[2] === 0x51 && r[3] === 0x42 && r[4] >= 1;
  }

  const WRITE_ERRORS = {
    1: "The reader rejected the new battery message",
    2: "Test mode was not confirmed",
    3: "The battery did not return its message to the arm command",
  };

  /* Returns {status, detail}; throws only when the reader sent no valid 41 02
     frame. Status 4 = stored, exit not confirmed (a BL1850B answers so after
     every store); 1 = rejected before any 1-Wire traffic; 2, 3 = no store. */
  async function writeMessage(c, msg) {
    check(c);
    c.clear();
    await send(c, 0x41, Array.from(msg), 2);
    const r = await c.read(4, 8000);
    debug.recv("<< " + hexDump(r));
    if (r.length !== 4 || r[0] !== 0x41 || r[1] !== 2) {
      throw new Error("No valid response from the reader (command 41)");
    }
    return { status: r[2], detail: r[3] };
  }

  /* Leave test mode; true only on a confirmed 06. */
  async function leaveTestMode(c) {
    for (let i = 0; i < 3; i++) {
      if (i) await sleep(400);
      try {
        const r = await request(c, 0xcc, [0xd9, 0xff, 0xff], 1, 1500);
        debug.info("Leave test mode, attempt " + (i + 1) + ": " + hexDump(r));
        if (r[0] === 0x06) return true;
      } catch (e) {
        debug.info("Leave test mode, attempt " + (i + 1) + " failed: " + e.message);
        if (!alive(c)) return false;
      }
    }
    return false;
  }

  /* Test mode -> 33 DA 04 -> exit, each step checked (ROM and 06). One retry
     when the register clear was not confirmed but the battery is ours and
     left test mode. DA 04 is never sent without a confirmed test mode. */
  async function clearErrorRegister(c, rom, st) {
    let daOk = false;
    let exitOk = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      st.tmMaybeOn = true;
      const tm = await request(c, 0x33, [0xd9, 0x96, 0xa5], 9);
      debug.info("Test mode reply: " + hexDump(tm));
      let romOk = same(tm.slice(0, 8), rom);
      if (romOk && tm[8] === 0x06) {
        const da = await request(c, 0x33, [0xda, 0x04], 9);
        debug.info("DA 04 reply: " + hexDump(da));
        romOk = same(da.slice(0, 8), rom);
        daOk = romOk && da[8] === 0x06;
      }
      exitOk = await leaveTestMode(c);
      st.tmMaybeOn = false;
      if (daOk || !exitOk || !romOk) break;
    }
    return { daOk, exitOk };
  }

  /* ---- backup of the message before every write (browser storage) ---- */
  function saveBackup(op, rom, msg) {
    const hex = hexDump(msg);
    debug.info("Backup (" + op + ") ROM " + hexDump(rom) + " message " + hex);
    try {
      const key = "quasar.lxt.backups";
      const list = JSON.parse(localStorage.getItem(key) || "[]");
      list.push({ t: new Date().toISOString(), op, rom: hexDump(rom), msg: hex });
      localStorage.setItem(key, JSON.stringify(list.slice(-50)));
      return true;
    } catch (e) {
      debug.error("Backup not saved in browser storage: " + e.message);
      return false;
    }
  }

  /* Can this pack be written? Same rule as PocketOBI: an ASCII model, not the
     old F0513 BMS (model all FF) and not a 4-cell 14.4 V pack (BL14xx). */
  function modelWritable(model) {
    if (allAre(model, 0xff)) return false;
    const name = String.fromCharCode(...model.slice(0, 7));
    return /^BL\d/.test(name) && !name.startsWith("BL14");
  }

  async function packWritable(c) {
    const model = await request(c, 0xcc, [0xdc, 0x0c], 16);
    if (!modelWritable(model)) return false;
    const m = await readMessage(c);
    return !allAre(m.rom, 0xff);
  }

  /* Message, model, message: equal ROM and message on both sides of the model
     read mean the model belongs to this battery. Returns the read, or null
     after telling the user why nothing is written. */
  async function readPack(c) {
    const a = await readMessage(c);
    const model = await request(c, 0xcc, [0xdc, 0x0c], 16);
    const b = await readMessage(c);
    if (!same(a.rom, b.rom) || !sameMessage(a.msg, b.msg) || allAre(a.rom, 0xff)) {
      await modal("Data Error", "The battery message differs between two reads. Reinsert the battery and read it again.");
      return null;
    }
    if (!modelWritable(model)) {
      await modal("Limited", "This battery model is read-only here.");
      return null;
    }
    if (allAre(a.rom, 0x00) || allAre(a.msg, 0x00) || allAre(a.msg, 0xff) || allAre(a.msg.slice(8), 0xff)) {
      await modal("Data Error", "The battery message looks empty or truncated. Nothing was written. Reinsert the battery and read it again.");
      return null;
    }
    return b;
  }

  /* Nibbles the BMS updates by itself at any time: bytes 8-9 and 24, and the
     checksums covering them (CS1 = nibble 42, CS4 = nibble 63). Seen on a
     BL1860B clone: 14 14 -> 34 34 -> 54 54 over three sessions, CS1 F5 -> F9 -> FD. */
  const LIVE_NIBBLES = new Set([16, 17, 18, 19, 42, 48, 49, 63]);
  const sameMessage = (x, y) => {
    for (let n = 0; n < 64; n++) if (!LIVE_NIBBLES.has(n) && nyb(x, n) !== nyb(y, n)) return false;
    return true;
  };

  /* Right after the confirmation: the same battery with the same message
     (apart from the nibbles the BMS updates itself). Returns the fresh read,
     which the caller writes from, or null. */
  async function unchanged(c, a) {
    const f = await readMessage(c);
    if (same(f.rom, a.rom) && sameMessage(f.msg, a.msg)) return f;
    await modal("Data Error", "The battery or its message changed since it was read. Nothing was written. Read the battery again.");
    return null;
  }

  /* Sends 0x41 and handles every status but 0 and 4 (no store was sent then).
     Returns the status (0 or 4), or null after telling the user. */
  async function writeChecked(c, msg, st) {
    st.tmMaybeOn = true;
    st.sent = true;
    const { status, detail } = await writeMessage(c, msg);
    const hex = " (" + hexDump([status, detail]) + ")";
    if (status === 0) {
      st.tmMaybeOn = false;
      return 0;
    }
    if (status === 4) {
      debug.info("Leaving test mode after the write was not confirmed" + hex);
      return 4;
    }
    st.sent = false;
    if (status === 1) {
      st.tmMaybeOn = false;
      await modal("Write Error", WRITE_ERRORS[1] + hex);
      return null;
    }
    const exitOk = await leaveTestMode(c);
    st.tmMaybeOn = false;
    await modal(
      "Write Error",
      (WRITE_ERRORS[status] || "Unknown reader status") + hex + (exitOk ? "" : " " + EXIT_TAIL)
    );
    return null;
  }

  const EXIT_TAIL = "Leaving test mode was not confirmed — remove and reinsert the battery, then press Read again.";
  const DA_TAIL = "Clearing the internal error register (DA 04) was not confirmed — press Reset battery message again.";
  const BACKUP_TAIL = "The backup was not saved in the browser; copy the old message shown above.";

  /* One message for a partial outcome; a toast only when everything is fine. */
  async function report(success, parts) {
    if (parts.length === 0) {
      toast(success);
      return;
    }
    await modal("Warning", parts.join("\n\n"));
  }

  /* After an exception: leave test mode if it may be on, then, if a store may
     have happened, read the message back to tell the user what is in the pack. */
  async function afterException(c, st, a, written, heading, e) {
    if (st.tmMaybeOn && alive(c)) {
      try {
        await leaveTestMode(c);
      } catch (_) {}
      st.tmMaybeOn = false;
    }
    if (!st.sent || !a || !written) {
      await modal("Connection Error", heading + "\n\n" + e.message);
      return;
    }
    let outcome = "Outcome unknown: the message may or may not have been written.";
    if (alive(c)) {
      try {
        const r = await readMessage(c);
        if (same(r.rom, a.rom)) {
          /* exact match, or the new message with only the bytes the BMS
             rewrites itself changed (and clearly not the old one) */
          const likeNew = sumsOk(r.msg) && changedBytes(written, r.msg).length === 0 &&
            changedBytes(a.msg, r.msg).length !== 0;
          if (same(r.msg, written) || likeNew) outcome = "The new message was written.";
          else if (same(r.msg, a.msg)) outcome = "Nothing was written.";
        }
      } catch (_) {}
    }
    await modal(
      "Connection Error",
      heading + "\n\n" + e.message + "\n\n" + outcome + " Read the battery before trying again. Battery message before the write: " + hexDump(a.msg)
    );
  }

  /* Reads the widget again from inside the operation (the lock stays on). */
  async function rereadWidget(widget) {
    internalRead = true;
    try {
      await widget.readBattery();
    } finally {
      internalRead = false;
    }
  }

  async function resetCycles(widget) {
    const c = conn;
    if (!alive(c)) {
      await modal("Error", "Serial port is not open. Please connect to the Arduino first.");
      return;
    }
    const st = { tmMaybeOn: false, sent: false };
    let a = null;
    let msg = null;
    try {
      a = await readPack(c);
      if (!a) return;
      if (!sumsOk(a.msg)) {
        await modal("Data Error", "The battery message checksums are invalid. The charge count was not changed. Use Reset battery message first.");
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
      a = await unchanged(c, a);
      if (!a) return;
      const backupOk = saveBackup("reset-cycles", a.rom, a.msg);

      msg = Uint8Array.from(a.msg);
      setCycles(msg, 0);
      const status = await writeChecked(c, msg, st);
      if (status === null) return;
      await sleep(3500); /* EN low: the BMS commits the message */
      let exitOk = true;
      if (status === 4) {
        exitOk = await leaveTestMode(c);
        st.tmMaybeOn = false;
      }

      const r = await readMessage(c);
      const parts = [];
      const ours = same(r.rom, a.rom);
      if (!ours || !sumsOk(r.msg) || getCycles(r.msg) !== 0 ||
          nyb(r.msg, 34) !== nyb(a.msg, 34) || nyb(r.msg, 40) !== nyb(a.msg, 40)) {
        const code = nyb(r.msg, 40);
        let hint = "";
        if (ours && code !== 0 && code !== 15 && (code !== nyb(a.msg, 40) || !sumsOk(r.msg))) {
          hint = " The BMS set failure code " + code + ". Use Reset battery message to clear it.";
        } else if (ours && !sumsOk(r.msg)) {
          hint = " The checksums are invalid. Use Reset battery message.";
        }
        parts.push("The charge count was not reset. Battery message now:\n" + hexDump(r.msg) +
          "\n\nBefore:\n" + oldHex + hint);
      } else {
        const changed = changedBytes(msg, r.msg);
        if (changed.length) {
          debug.info("BMS changed bytes: " + changed.join(", "));
          parts.push("The message was written, but the BMS changed bytes " + changed.join(", ") + ".");
        }
      }
      if (!exitOk) parts.push(EXIT_TAIL);
      if (!backupOk) parts.push(BACKUP_TAIL);
      await report("Charge count reset to 0", parts);
      if (ours && exitOk) await rereadWidget(widget);
    } catch (e) {
      await afterException(c, st, a, msg, "Lost communication while resetting the charge count:", e);
    } finally {
      if (st.tmMaybeOn && alive(c)) {
        try {
          await leaveTestMode(c);
        } catch (_) {}
      }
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

  /* ---- cell check before an unlock (idea from PocketOBI, own code) ----
     Blocks: a cell below 1 V (dead group or broken sense wire), above 4.3 V,
     or a temperature sensor outside -30..100 °C. Warns: imbalance over 0.3 V
     (stronger when the fullest cell is above 3.9 V), or live data unreadable.
     A pack that charges and works is not locked and never reaches this check. */
  async function cellCheck(c) {
    const block = [];
    const warn = [];
    const live = await request(c, 0xcc, [0xd7, 0x00, 0x00, 0xff], 29);
    if (allAre(live.slice(0, 12), 0xff)) {
      warn.push("Cell voltages could not be read: the cells were not checked.");
      return { block, warn };
    }
    const cells = [2, 4, 6, 8, 10].map((o) => u16(live, o) / 1000);
    cells.forEach((v, i) => {
      const at = "Cell " + (i + 1) + ": " + v.toFixed(3) + " V";
      if (v < 1) block.push(at + ", dead cell group or broken sense wire.");
      else if (v > 4.3) block.push(at + ", above 4.3 V: overcharged cell.");
    });
    for (const o of [14, 16]) {
      const t = (u16(live, o) - 2731) / 10;
      if (t < -30 || t > 100) block.push("Temperature sensor reads " + t.toFixed(1) + " °C: sensor fault.");
    }
    const max = Math.max(...cells);
    const diff = max - Math.min(...cells);
    if (diff > 0.3) {
      warn.push(max > 3.9
        ? "Cell imbalance " + diff.toFixed(3) + " V on a nearly full battery: a weak cell group is likely, charge it only under supervision."
        : "Cell imbalance " + diff.toFixed(3) + " V (over 0.3 V): check the cells and their wires before unlocking.");
    }
    debug.info("Cell check: " + cells.map((v) => v.toFixed(3)).join(" ") + " V, block " + block.length + ", warn " + warn.length);
    return { block, warn };
  }

  /* Tells the user why nothing is written; true when the unlock must stop. */
  async function hardwareFault(hw) {
    if (!hw.block.length) return false;
    for (const line of hw.block) debug.info("Hardware fault: " + line);
    await modal("Hardware Fault", "The battery is not unlocked: " + hw.block[0] + " Nothing was written.");
    return true;
  }

  async function resetMessage(widget) {
    const c = conn;
    if (!alive(c)) {
      await modal("Error", "Serial port is not open. Please connect to the Arduino first.");
      return;
    }
    const st = { tmMaybeOn: false, sent: false };
    let a = null;
    let fixed = null;
    try {
      a = await readPack(c);
      if (!a) return;
      const hw = await cellCheck(c);
      if (await hardwareFault(hw)) return;
      const warnText = hw.warn.length ? " " + hw.warn.join(" ") : "";
      fixed = repairedMessage(a.msg);
      const oldHex = hexDump(a.msg);

      if (same(fixed, a.msg)) {
        const ok = await confirmDialog(
          "Reset battery message",
          "The battery message is already valid: no charger lock, no failure code to clear and all checksums correct. Clear only the internal error register (DA 04)?" + warnText,
          "Clear"
        );
        if (!ok) return;
        a = await unchanged(c, a);
        if (!a) return;
        if (await hardwareFault(await cellCheck(c))) return;
        const { daOk, exitOk } = await clearErrorRegister(c, a.rom, st);
        const parts = [];
        if (!daOk) parts.push(DA_TAIL);
        if (!exitOk) parts.push(EXIT_TAIL);
        await report("Internal error register cleared", parts);
        if (exitOk) await rereadWidget(widget);
        return;
      }

      const code = nyb(a.msg, 40);
      const odd = [0, 3, 4].filter((k) => !sumOk(a.msg, k)).map((k) => "CS" + k);
      let notes = warnText;
      if (code !== 0 && code !== 15) notes += " Failure code now: " + code + ". If the fault is real, the BMS will set it again.";
      if (odd.length) notes += " Unusual checksum damage (" + odd.join(", ") + "): check the message before writing.";
      const ok = await confirmDialog(
        "Reset battery message",
        "The charger lock and the failure code (except 15, capacity below 70 %) will be cleared and the checksums recomputed." +
          notes + " Current battery message (save it):\n" +
          oldHex + "\n\nNew battery message:\n" + hexDump(fixed) + "\n\nDo not remove the battery during the write.",
        "Write"
      );
      if (!ok) return;
      a = await unchanged(c, a);
      if (!a) return;
      if (await hardwareFault(await cellCheck(c))) return;
      fixed = repairedMessage(a.msg);
      const backupOk = saveBackup("reset-message", a.rom, a.msg);

      const status = await writeChecked(c, fixed, st);
      if (status === null) return;
      await sleep(3500); /* EN low: the BMS commits the message */
      let exitOk = true;
      let daOk = false;
      if (status === 4) {
        exitOk = await leaveTestMode(c);
        st.tmMaybeOn = false;
      }
      if (exitOk) ({ daOk, exitOk } = await clearErrorRegister(c, a.rom, st));
      await sleep(500);

      const r = await readMessage(c);
      const parts = [];
      const ours = same(r.rom, a.rom);
      if (!ours || !sumsOk(r.msg) || nyb(r.msg, 34) !== 0 || nyb(r.msg, 40) !== nyb(fixed, 40) ||
          getCycles(r.msg) !== getCycles(a.msg)) {
        parts.push("The battery message was not reset. Battery message now:\n" + hexDump(r.msg) +
          "\n\nBefore:\n" + oldHex);
      } else {
        const changed = changedBytes(fixed, r.msg);
        if (changed.length) {
          debug.info("BMS changed bytes: " + changed.join(", "));
          parts.push("The message was written, but the BMS changed bytes " + changed.join(", ") + ".");
        }
      }
      if (!daOk) parts.push(DA_TAIL);
      if (!exitOk) parts.push(EXIT_TAIL);
      if (!backupOk) parts.push(BACKUP_TAIL);
      await report("Battery message reset", parts);
      if (ours && exitOk) await rereadWidget(widget);
    } catch (e) {
      await afterException(c, st, a, fixed, "Lost communication while resetting battery message:", e);
    } finally {
      if (st.tmMaybeOn && alive(c)) {
        try {
          await leaveTestMode(c);
        } catch (_) {}
      }
    }
  }

  /* ---- internal BMS counters: read-only, BMS type 0 only (it answers CC DC 0B
     with 16 bytes and 06). Addresses from rosvall/makita-lxt-protocol, checked
     on BL1815N, BL1830B, BL1850B; the overload formula is PocketOBI's. ---- */
  const COUNTER_ROWS = ["Health, mAh (%)", "Overdischarges", "Overloads"];

  async function readD4(c, addr, n) {
    const r = await request(c, 0xcc, [0xd4, addr & 0xff, addr >> 8, n], n + 1);
    if (r[n] !== 0x06) throw new Error("No 06 after CC D4 " + addr.toString(16).toUpperCase());
    return r.slice(0, n);
  }

  /* Returns the row values, or null if the BMS is not type 0. */
  async function readCounters(c, msg) {
    const type = await request(c, 0xcc, [0xdc, 0x0b], 17);
    if (type[16] !== 0x06) return null;
    const h = await readD4(c, 0x150, 2);
    const od = await readD4(c, 0x0ba, 1);
    const b = await readD4(c, 0x08d, 7);
    const mah = h[0] | (h[1] << 8);
    const nominal = (((msg[16] & 0x0f) << 4) | (msg[16] >> 4)) * 100; /* passport capacity, Ah x 10 */
    const ol = (((b[4] & 3) << 8) | b[3]) + ((b[0] >> 6) | ((b[1] & 0x3f) << 2)) +
      ((b[5] >> 4) | ((b[6] & 0x0f) << 4));
    return [
      nominal ? mah + " (" + Math.round((mah * 100) / nominal) + " %)" : String(mah),
      String(od[0]),
      String(ol),
    ];
  }

  /* Rows are added after the upstream table; the upstream insertBatteryData
     is private to its widget. */
  function setCounterRows(container, values) {
    const tbody = container.querySelector("tbody");
    if (!tbody) return;
    COUNTER_ROWS.forEach((name, i) => {
      let tr = tbody.querySelector('tr[data-counter="' + i + '"]');
      if (!tr) {
        tr = document.createElement("tr");
        tr.dataset.counter = String(i);
        const p = document.createElement("td");
        p.textContent = name;
        const v = document.createElement("td");
        v.className = "value";
        tr.append(p, v);
        tr.addEventListener("click", () => tr.classList.toggle("selected"));
        tbody.appendChild(tr);
      }
      tr.querySelector("td.value").textContent = values ? values[i] : "";
    });
  }

  /* ---- conclusion: what in the read data can stop the original charger ----
     Thresholds: deep discharge 2.5 V per cell, imbalance 0.3 V (synrais, code 7),
     charge temperature 0-50 °C (approximate). A clean result points to hardware:
     the charger also checks the charge contact and the thermistor contact T,
     which the reader cannot see. */
  const u16 = (d, o) => d[o] | (d[o + 1] << 8);

  /* Returns the conclusion lines (English; i18n.js translates them). */
  function conclusion(msg, live, cellCount) {
    const out = [];
    const lock = nyb(msg, 34);
    const code = nyb(msg, 40);
    const badSums = SUMS.map((_, k) => k).filter((k) => !sumOk(msg, k)).map((k) => "CS" + k);
    if (lock) out.push("Charger lock is set (nibble 34 = " + lock + "). Use Reset battery message.");
    if (code === 15) out.push("Failure code 15: capacity below 70 %. The BMS sets it itself; it does not block the charger.");
    else if (code) out.push("Failure code " + code + ". Use Reset battery message; if the fault is real, the BMS will set it again.");
    if (badSums.length) out.push("Checksums invalid (" + badSums.join(", ") + "). Use Reset battery message.");
    if (live) {
      const cells = [2, 4, 6, 8, 10].slice(0, cellCount).map((o) => u16(live, o) / 1000);
      cells.forEach((v, i) => {
        const at = "Cell " + (i + 1) + ": " + v.toFixed(3) + " V";
        if (v < 1) out.push(at + ", dead cell group or broken sense wire.");
        else if (v < 2.5) out.push(at + ", below 2.5 V: deep discharge.");
        else if (v > 4.25) out.push(at + ", above 4.25 V.");
      });
      const diff = Math.max(...cells) - Math.min(...cells);
      if (diff > 0.3) out.push("Cell imbalance " + diff.toFixed(3) + " V (over 0.3 V): check the cells and their wires.");
      for (const o of [14, 16]) {
        const t = (u16(live, o) - 2731) / 10;
        if (t < -30 || t > 100) out.push("Temperature sensor reads " + t.toFixed(1) + " °C: sensor fault.");
        else if (t < 0 || t > 50) out.push("Temperature " + t.toFixed(1) + " °C: outside 0–50 °C, the charger waits.");
      }
    } else {
      out.push("Live data not available: only the battery message was checked.");
    }
    if (!out.length || (out.length === 1 && !live)) {
      out.push("No lock or fault found in the battery data.");
      out.push("If the original charger still refuses (red and green blinking), look for a hardware fault: the fuse on the charge contact, the thermistor contact T, dirty contacts.");
    }
    return out;
  }

  /* Reads model, message and live data; returns { msg, lines }, or null for
     an empty message. */
  async function readConclusion(c) {
    const model = await request(c, 0xcc, [0xdc, 0x0c], 16);
    const { msg } = await readMessage(c);
    if (allAre(msg, 0xff) || allAre(msg, 0x00)) return null;
    let live = await request(c, 0xcc, [0xd7, 0x00, 0x00, 0xff], 29);
    if (allAre(live.slice(0, 12), 0xff)) live = null;
    const name = String.fromCharCode(...model.slice(0, 7));
    return { msg, lines: conclusion(msg, live, name.startsWith("BL14") ? 4 : 5) };
  }

  /* One row, one text line per finding (each line is translated alone). */
  function setConclusionRow(container, lines) {
    const tbody = container.querySelector("tbody");
    if (!tbody) return;
    let tr = tbody.querySelector('tr[data-counter="conclusion"]');
    if (!tr) {
      tr = document.createElement("tr");
      tr.dataset.counter = "conclusion";
      const p = document.createElement("td");
      p.textContent = "Conclusion";
      const v = document.createElement("td");
      v.className = "value";
      tr.append(p, v);
      tr.addEventListener("click", () => tr.classList.toggle("selected"));
      tbody.appendChild(tr);
    }
    const v = tr.querySelector("td.value");
    v.textContent = "";
    for (const line of lines || []) {
      const div = document.createElement("div");
      div.textContent = line;
      v.appendChild(div);
    }
  }

  /* ---- one owner of the port: our operations and every battery read ---- */
  let busy = false;
  let internalRead = false;
  let widgetUpdated = false;
  const PAGE_IDS = ["read-btn", "read-again-btn", "connect-btn", "module-select", "interface-select"];

  /* Runs fn with every control that talks to the port disabled. Widget
     buttons get their old state back unless a battery read set them; page
     controls get their old state back, but the read buttons stay off when the
     port was closed meanwhile. */
  async function exclusive(container, fn) {
    if (busy) return undefined;
    busy = true;
    widgetUpdated = false;
    const saved = [];
    try {
      for (const el of container.querySelectorAll("button")) {
        saved.push([el, el.disabled, false]);
        el.disabled = true;
      }
      for (const id of PAGE_IDS) {
        const el = document.getElementById(id);
        if (!el) continue;
        saved.push([el, el.disabled, true]);
        el.disabled = true;
      }
      return await fn();
    } finally {
      for (const [el, was, page] of saved) {
        if (!page && widgetUpdated) continue;
        el.disabled = page && !live() && (el.id === "read-btn" || el.id === "read-again-btn") ? true : was;
      }
      busy = false;
    }
  }

  /* ---- inject the buttons into the LXT widget ---- */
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

    let ours = false;
    const run = (op) => exclusive(container, () => op(widget));
    button.addEventListener("click", () => {
      if (ours) return run(resetCycles);
    });

    /* Replace the upstream "Reset battery message" handler (Not Implemented):
       a clone has no listeners. With the stock firmware both of our buttons
       stay hidden. */
    const oldMsgButton = container.querySelector('[data-action="reset-message"]');
    let msgButton = null;
    if (oldMsgButton) {
      msgButton = oldMsgButton.cloneNode(true);
      msgButton.style.display = "none"; /* shown only for QuasarOBI and a writable pack */
      oldMsgButton.replaceWith(msgButton);
      msgButton.addEventListener("click", () => {
        if (ours) return run(resetMessage);
      });
    }

    const clearButton = container.querySelector('[data-action="clear"]');
    if (clearButton) clearButton.addEventListener("click", () => {
      setCounterRows(container, null);
      setConclusionRow(container, null);
    });

    const origReadBattery = widget.readBattery;
    async function readAndCheck() {
      widgetUpdated = true;
      const ok = await origReadBattery.apply(widget, arguments);
      ours = false;
      if (ok && live()) {
        let found = null, values = null;
        try {
          found = await readConclusion(conn);
        } catch (e) {
          debug.error("Conclusion failed: " + e.message);
        }
        if (found) {
          try {
            values = (await readCounters(conn, found.msg)) || ["—", "—", "—"];
          } catch (e) {
            debug.error("Counter read failed: " + e.message);
          }
        }
        setCounterRows(container, values);
        setConclusionRow(container, found ? found.lines : null);
        try {
          ours = (await isQuasarFirmware(conn)) && (await packWritable(conn));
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
    }
    widget.readBattery = async function () {
      if (internalRead) return readAndCheck.apply(this, arguments);
      if (busy) return false;
      const ok = await exclusive(container, () => readAndCheck.apply(this, arguments));
      return ok === true;
    };
    return widget;
  };
})();
