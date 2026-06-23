/* PilotBPM PDF Editor
 * Client-side PDF fill/sign/annotate. Rendering via pdf.js, export via pdf-lib.
 * Saved signatures persist per-user through the PilotBPM applet_storage bridge
 * (falls back to localStorage when run standalone).
 */
(function () {
  "use strict";

  pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdfjs/pdf.worker.min.js";
  var PDFLib = window.PDFLib;

  // ---- element refs ----
  var $ = function (id) { return document.getElementById(id); };
  var stage = $("stage"), emptyState = $("emptyState");
  var fileInput = $("fileInput"), imgInput = $("imgInput");
  var textCtl = $("textCtl"), fontSize = $("fontSize"), fontColor = $("fontColor");
  var sigModal = $("sigModal"), pad = $("pad"), padHint = $("padHint"), sigName = $("sigName");
  var sigList = $("sigList"), toast = $("toast");

  // ---- state ----
  var ctx = { scopes: [] };
  var pdfBytes = null;            // ArrayBuffer of the loaded PDF
  var pages = [];                 // { el, scale, pageNumber }
  var objects = [];               // overlay objects
  var selected = null;
  var seq = 0;
  var signatures = [];            // [{ id, name, dataUrl }]

  // ---------------------------------------------------------------- storage
  var canSync = false;
  var Store = {
    get: function (k) {
      if (canSync) return window.PilotBPM.storage.get(k);
      try { return Promise.resolve(JSON.parse(localStorage.getItem("pdfed:" + k))); } catch (e) { return Promise.resolve(null); }
    },
    set: function (k, v) {
      if (canSync) return window.PilotBPM.storage.set(k, v);
      try { localStorage.setItem("pdfed:" + k, JSON.stringify(v)); } catch (e) {}
      return Promise.resolve();
    },
  };

  function showToast(msg) {
    toast.textContent = msg; toast.classList.add("show");
    setTimeout(function () { toast.classList.remove("show"); }, 1800);
  }

  // ---------------------------------------------------------------- bootstrap
  function boot(context) {
    ctx = context || { scopes: [] };
    canSync = !!(window.PilotBPM && ctx.scopes && ctx.scopes.indexOf("applet_storage") !== -1);
    if (window.PilotBPM && ctx.scopes && ctx.scopes.indexOf("read_current_user") !== -1) {
      window.PilotBPM.request("read_current_user").then(function (u) {
        if (u && u.name) { $("who").textContent = "Signed in as " + u.name; if (!sigName.value) sigName.value = u.name; }
      }).catch(function () {});
    }
    Store.get("signatures").then(function (list) {
      signatures = Array.isArray(list) ? list : [];
      renderSignatures();
    });
  }

  if (window.PilotBPM && typeof window.PilotBPM.ready === "function") {
    window.PilotBPM.ready(boot);
  } else {
    boot({ scopes: [] });
  }

  // ---------------------------------------------------------------- load PDF
  ["openBtn", "openBtn2"].forEach(function (id) { var b = $(id); if (b) b.addEventListener("click", function () { fileInput.click(); }); });
  fileInput.addEventListener("change", function (e) { if (e.target.files[0]) loadPdf(e.target.files[0]); fileInput.value = ""; });

  stage.addEventListener("dragover", function (e) { e.preventDefault(); stage.classList.add("drag"); });
  stage.addEventListener("dragleave", function () { stage.classList.remove("drag"); });
  stage.addEventListener("drop", function (e) {
    e.preventDefault(); stage.classList.remove("drag");
    var f = e.dataTransfer.files[0];
    if (f && f.type === "application/pdf") loadPdf(f);
  });
  stage.addEventListener("mousedown", function (e) { if (e.target === stage) deselect(); });

  function loadPdf(file) {
    var reader = new FileReader();
    reader.onload = function () {
      pdfBytes = reader.result;
      renderPdf(reader.result);
    };
    reader.readAsArrayBuffer(file);
  }

  function renderPdf(buffer) {
    objects.forEach(function (o) { o.el.remove(); });
    objects = []; pages = []; selected = null;
    Array.prototype.slice.call(stage.querySelectorAll(".page")).forEach(function (p) { p.remove(); });
    if (emptyState) emptyState.style.display = "none";

    var data = buffer.slice(0); // pdf.js transfers/detaches the buffer
    pdfjsLib.getDocument({ data: data }).promise.then(function (pdf) {
      var targetWidth = Math.min(900, stage.clientWidth - 48);
      var chain = Promise.resolve();
      for (var n = 1; n <= pdf.numPages; n++) {
        (function (pageNum) {
          chain = chain.then(function () {
            return pdf.getPage(pageNum).then(function (page) {
              var base = page.getViewport({ scale: 1 });
              var scale = targetWidth / base.width;
              var viewport = page.getViewport({ scale: scale });
              var pageEl = document.createElement("div");
              pageEl.className = "page";
              pageEl.style.width = viewport.width + "px";
              pageEl.style.height = viewport.height + "px";
              var canvas = document.createElement("canvas");
              canvas.width = viewport.width; canvas.height = viewport.height;
              pageEl.appendChild(canvas);
              stage.appendChild(pageEl);
              pages.push({ el: pageEl, scale: scale, pageNumber: pageNum });
              wirePageDrop(pages.length - 1, pageEl);
              return page.render({ canvasContext: canvas.getContext("2d"), viewport: viewport }).promise;
            });
          });
        })(n);
      }
      chain.then(function () {
        ["textBtn", "sigBtn", "imgBtn", "saveBtn"].forEach(function (id) { $(id).disabled = false; });
        showToast("Loaded " + pdf.numPages + " page" + (pdf.numPages > 1 ? "s" : ""));
      });
    }).catch(function (err) { showToast("Could not open PDF"); console.error(err); });
  }

  // ---------------------------------------------------------------- objects
  function makeObject(type, pageIndex, opts) {
    var el = document.createElement("div");
    el.className = "obj " + type;
    el.style.left = (opts.left || 40) + "px";
    el.style.top = (opts.top || 40) + "px";
    var obj = { id: ++seq, type: type, pageIndex: pageIndex, el: el };

    var remove = document.createElement("button");
    remove.className = "remove"; remove.textContent = "\u00d7";
    remove.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
    remove.addEventListener("click", function (e) { e.stopPropagation(); removeObject(obj); });
    var handle = document.createElement("div");
    handle.className = "handle";

    if (type === "text") {
      el.style.fontSize = (opts.fontSize || 16) + "px";
      el.style.color = opts.color || "#111111";
      el.textContent = opts.text || "Text";
      obj.fontSize = opts.fontSize || 16;
      obj.color = opts.color || "#111111";
      el.addEventListener("dblclick", function () { editText(obj); });
    } else {
      var img = document.createElement("img");
      img.src = opts.dataUrl;
      el.appendChild(img);
      obj.dataUrl = opts.dataUrl;
      var w = opts.width || 180;
      var h = opts.height || (w * (opts.ratio || 0.4));
      el.style.width = w + "px"; el.style.height = h + "px";
    }

    el.appendChild(remove); el.appendChild(handle);
    el.addEventListener("pointerdown", function (e) { startDrag(e, obj); });
    handle.addEventListener("pointerdown", function (e) { e.stopPropagation(); startResize(e, obj); });
    pages[pageIndex].el.appendChild(el);
    objects.push(obj);
    select(obj);
    return obj;
  }

  function removeObject(obj) {
    obj.el.remove();
    objects = objects.filter(function (o) { return o !== obj; });
    if (selected === obj) deselect();
  }

  function select(obj) {
    if (selected && selected !== obj) selected.el.classList.remove("selected");
    selected = obj; obj.el.classList.add("selected");
    if (obj.type === "text") showTextCtl(obj); else hideTextCtl();
  }
  function deselect() {
    if (selected) { selected.el.classList.remove("selected"); if (selected.type === "text") selected.el.setAttribute("contenteditable", "false"); }
    selected = null; hideTextCtl();
  }

  function editText(obj) {
    obj.el.setAttribute("contenteditable", "true");
    obj.el.focus();
    var range = document.createRange(); range.selectNodeContents(obj.el);
    var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    obj.el.addEventListener("blur", function () {
      obj.el.setAttribute("contenteditable", "false");
      obj.text = obj.el.textContent;
    }, { once: true });
  }

  // ---- drag / resize ----
  function startDrag(e, obj) {
    if (obj.el.getAttribute("contenteditable") === "true") return;
    e.preventDefault(); select(obj);
    var startX = e.clientX, startY = e.clientY;
    var ol = parseFloat(obj.el.style.left), ot = parseFloat(obj.el.style.top);
    obj.el.setPointerCapture(e.pointerId);
    function move(ev) {
      obj.el.style.left = (ol + ev.clientX - startX) + "px";
      obj.el.style.top = (ot + ev.clientY - startY) + "px";
      if (obj.type === "text") positionTextCtl(obj);
    }
    function up() { obj.el.removeEventListener("pointermove", move); obj.el.removeEventListener("pointerup", up); }
    obj.el.addEventListener("pointermove", move);
    obj.el.addEventListener("pointerup", up);
  }

  function startResize(e, obj) {
    e.preventDefault(); select(obj);
    var startX = e.clientX, startY = e.clientY;
    var startW = obj.el.offsetWidth, startH = obj.el.offsetHeight;
    var startFont = obj.fontSize || 16;
    obj.el.setPointerCapture(e.pointerId);
    function move(ev) {
      var dw = ev.clientX - startX;
      if (obj.type === "text") {
        var f = Math.max(6, startFont + dw * 0.25);
        obj.fontSize = f; obj.el.style.fontSize = f + "px"; fontSize.value = Math.round(f);
      } else {
        var ratio = startH / startW;
        var w = Math.max(24, startW + dw);
        obj.el.style.width = w + "px"; obj.el.style.height = (w * ratio) + "px";
      }
    }
    function up() { obj.el.removeEventListener("pointermove", move); obj.el.removeEventListener("pointerup", up); }
    obj.el.addEventListener("pointermove", move);
    obj.el.addEventListener("pointerup", up);
  }

  function wirePageDrop() { /* reserved: drop images onto a specific page */ }

  function firstVisiblePage() {
    var top = stage.scrollTop, best = 0, bestDist = Infinity;
    pages.forEach(function (p, i) {
      var d = Math.abs(p.el.offsetTop - top - 20);
      if (d < bestDist) { bestDist = d; best = i; }
    });
    return best;
  }

  // ---- toolbar: text / image ----
  $("textBtn").addEventListener("click", function () {
    var pi = firstVisiblePage();
    var obj = makeObject("text", pi, { left: 60, top: 60, fontSize: 18, color: fontColor.value });
    editText(obj);
  });
  $("imgBtn").addEventListener("click", function () { imgInput.click(); });
  imgInput.addEventListener("change", function (e) {
    var f = e.target.files[0]; imgInput.value = "";
    if (!f) return;
    var r = new FileReader();
    r.onload = function () {
      var im = new Image();
      im.onload = function () {
        makeObject("image", firstVisiblePage(), { dataUrl: r.result, width: Math.min(240, im.width), ratio: im.height / im.width });
      };
      im.src = r.result;
    };
    r.readAsDataURL(f);
  });

  // ---- floating text controls ----
  function showTextCtl(obj) { fontSize.value = Math.round(obj.fontSize); fontColor.value = toHex(obj.color); textCtl.style.display = "flex"; positionTextCtl(obj); }
  function hideTextCtl() { textCtl.style.display = "none"; }
  function positionTextCtl(obj) {
    var r = obj.el.getBoundingClientRect();
    textCtl.style.left = r.left + "px";
    textCtl.style.top = Math.max(8, r.top - 44) + "px";
  }
  fontSize.addEventListener("input", function () { if (selected && selected.type === "text") { selected.fontSize = +fontSize.value; selected.el.style.fontSize = fontSize.value + "px"; } });
  fontColor.addEventListener("input", function () { if (selected && selected.type === "text") { selected.color = fontColor.value; selected.el.style.color = fontColor.value; } });

  // ---------------------------------------------------------------- signatures
  var sigBtn = $("sigBtn"), newSigBtn = $("newSigBtn");
  sigBtn.addEventListener("click", openSigModal);
  newSigBtn.addEventListener("click", openSigModal);
  $("sigCancel").addEventListener("click", closeSigModal);

  var pctx, drawing = false, hasInk = false, ink = "#111827", bounds;
  function openSigModal() {
    sigModal.classList.add("open");
    setupPad();
  }
  function closeSigModal() { sigModal.classList.remove("open"); }

  function setupPad() {
    pad.width = pad.clientWidth * 2; pad.height = pad.clientHeight * 2;
    pctx = pad.getContext("2d"); pctx.scale(2, 2);
    pctx.lineWidth = 2.5; pctx.lineCap = "round"; pctx.lineJoin = "round";
    hasInk = false; padHint.style.display = "grid";
    bounds = { minX: Infinity, minY: Infinity, maxX: 0, maxY: 0 };
  }
  function padPos(e) { var r = pad.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  pad.addEventListener("pointerdown", function (e) { drawing = true; pad.setPointerCapture(e.pointerId); var p = padPos(e); pctx.strokeStyle = ink; pctx.beginPath(); pctx.moveTo(p.x, p.y); track(p); });
  pad.addEventListener("pointermove", function (e) { if (!drawing) return; var p = padPos(e); pctx.lineTo(p.x, p.y); pctx.stroke(); track(p); hasInk = true; padHint.style.display = "none"; });
  pad.addEventListener("pointerup", function () { drawing = false; });
  function track(p) { bounds.minX = Math.min(bounds.minX, p.x); bounds.minY = Math.min(bounds.minY, p.y); bounds.maxX = Math.max(bounds.maxX, p.x); bounds.maxY = Math.max(bounds.maxY, p.y); }

  Array.prototype.forEach.call(document.querySelectorAll(".swatch"), function (s) {
    s.addEventListener("click", function () {
      document.querySelectorAll(".swatch").forEach(function (x) { x.classList.remove("active"); });
      s.classList.add("active"); ink = s.getAttribute("data-ink");
    });
  });
  $("clearPad").addEventListener("click", setupPad);

  function trimmedDataUrl() {
    if (!hasInk) return null;
    var pad2 = 12;
    var x = Math.max(0, bounds.minX - pad2), y = Math.max(0, bounds.minY - pad2);
    var w = Math.min(pad.clientWidth, bounds.maxX + pad2) - x;
    var h = Math.min(pad.clientHeight, bounds.maxY + pad2) - y;
    var out = document.createElement("canvas");
    out.width = w * 2; out.height = h * 2;
    out.getContext("2d").drawImage(pad, x * 2, y * 2, w * 2, h * 2, 0, 0, w * 2, h * 2);
    return { dataUrl: out.toDataURL("image/png"), ratio: h / w };
  }

  function placeSignature(dataUrl, ratio) {
    makeObject("sig", firstVisiblePage(), { dataUrl: dataUrl, width: 200, ratio: ratio || 0.4 });
  }

  $("sigPlace").addEventListener("click", function () {
    var s = trimmedDataUrl(); if (!s) { showToast("Draw a signature first"); return; }
    placeSignature(s.dataUrl, s.ratio); closeSigModal();
  });
  $("sigSave").addEventListener("click", function () {
    var s = trimmedDataUrl(); if (!s) { showToast("Draw a signature first"); return; }
    var name = (sigName.value || "Signature").trim();
    var sig = { id: "s" + Date.now(), name: name, dataUrl: s.dataUrl, ratio: s.ratio };
    signatures.unshift(sig);
    if (signatures.length > 12) signatures = signatures.slice(0, 12);
    Store.set("signatures", signatures).then(function () { showToast(canSync ? "Saved to your signatures" : "Saved on this device"); });
    renderSignatures();
    placeSignature(s.dataUrl, s.ratio);
    closeSigModal();
  });

  function renderSignatures() {
    sigList.innerHTML = "";
    if (!signatures.length) {
      var empty = document.createElement("div");
      empty.className = "sig-empty";
      empty.textContent = "No saved signatures yet. Create one and reuse it on any document.";
      sigList.appendChild(empty);
      return;
    }
    signatures.forEach(function (sig) {
      var card = document.createElement("div"); card.className = "sig-card";
      var img = document.createElement("img"); img.src = sig.dataUrl; card.appendChild(img);
      var name = document.createElement("div"); name.className = "name";
      var label = document.createElement("span"); label.textContent = sig.name;
      var del = document.createElement("button"); del.className = "del"; del.textContent = "\u00d7";
      del.title = "Delete signature";
      del.addEventListener("click", function (e) {
        e.stopPropagation();
        signatures = signatures.filter(function (x) { return x.id !== sig.id; });
        Store.set("signatures", signatures); renderSignatures();
      });
      name.appendChild(label); name.appendChild(del); card.appendChild(name);
      card.addEventListener("click", function () { placeSignature(sig.dataUrl, sig.ratio); });
      sigList.appendChild(card);
    });
  }

  // ---------------------------------------------------------------- export
  $("saveBtn").addEventListener("click", function () { exportPdf().catch(function (e) { console.error(e); showToast("Export failed"); }); });

  async function exportPdf() {
    if (!pdfBytes) return;
    deselect();
    showToast("Building PDF…");
    var doc = await PDFLib.PDFDocument.load(pdfBytes.slice(0));
    var font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    var docPages = doc.getPages();

    for (var i = 0; i < objects.length; i++) {
      var o = objects[i];
      var page = pages[o.pageIndex];
      var pdfPage = docPages[o.pageNumber - 1];
      var size = pdfPage.getSize();
      var scale = page.scale;
      var left = parseFloat(o.el.style.left);
      var top = parseFloat(o.el.style.top);

      if (o.type === "text") {
        var fs = (o.fontSize || 16) / scale;
        var ascent = (o.fontSize || 16) * 0.8 / scale;
        var c = hexToRgb(o.color || "#111111");
        pdfPage.drawText(o.el.textContent || "", {
          x: left / scale,
          y: size.height - (top / scale) - ascent,
          size: fs,
          font: font,
          color: PDFLib.rgb(c.r, c.g, c.b),
        });
      } else {
        var w = o.el.offsetWidth / scale;
        var h = o.el.offsetHeight / scale;
        var bytes = dataUrlToBytes(o.dataUrl);
        var img = o.dataUrl.indexOf("image/png") !== -1 ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
        pdfPage.drawImage(img, {
          x: left / scale,
          y: size.height - (top / scale) - h,
          width: w,
          height: h,
        });
      }
    }

    var out = await doc.save();
    var blob = new Blob([out], { type: "application/pdf" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "edited.pdf";
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
    showToast("Downloaded edited.pdf");
  }

  // ---------------------------------------------------------------- helpers
  function dataUrlToBytes(dataUrl) {
    var b64 = dataUrl.split(",")[1];
    var bin = atob(b64);
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }
  function hexToRgb(hex) {
    var m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || "#111111");
    if (!m) return { r: 0.07, g: 0.07, b: 0.07 };
    return { r: parseInt(m[1], 16) / 255, g: parseInt(m[2], 16) / 255, b: parseInt(m[3], 16) / 255 };
  }
  function toHex(c) { return c && c[0] === "#" ? c : "#111111"; }
})();
