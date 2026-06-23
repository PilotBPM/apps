/* PilotBPM PDF Editor
 * Client-side PDF fill / sign / annotate + page management.
 *   - Rendering: pdf.js   - Export: pdf-lib
 *   - Saved signatures persist per-user via the PilotBPM applet_storage bridge
 *     (falls back to localStorage when run standalone).
 *
 * Export strategy (robust + predictable):
 *   - Pages WITHOUT overlays are copied as vectors (text stays selectable),
 *     with any rotation applied via setRotation.
 *   - Pages WITH overlays are rendered to a canvas at the page's rotation, the
 *     overlays are composited in display space (no rotation math), and the
 *     result is embedded as an image page. This is always WYSIWYG.
 */
(function () {
  "use strict";

  pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdfjs/pdf.worker.min.js";
  var PDFLib = window.PDFLib;
  var LETTER = { w: 612, h: 792 };
  var $ = function (id) { return document.getElementById(id); };

  var stage = $("stage"), thumbs = $("thumbs"), emptyState = $("emptyState");
  var fileInput = $("fileInput"), imgInput = $("imgInput"), insertInput = $("insertInput");
  var textCtl = $("textCtl"), fontSize = $("fontSize"), fontColor = $("fontColor");
  var sigModal = $("sigModal"), pad = $("pad"), padHint = $("padHint"), sigName = $("sigName"), savedSigs = $("savedSigs");
  var toast = $("toast");

  // ---- state ----
  var ctx = { scopes: [] };
  var sources = {};               // srcId -> { bytes:Uint8Array, pdfjs:Promise<doc> }
  var srcSeq = 0;
  var model = [];                 // [{ uid, srcId, srcIndex, rotation }]
  var overlays = {};              // uid -> [ { id, type, lx, ty, wN, hN, fontRatio, color, text, dataUrl } ]
  var uidSeq = 0, objSeq = 0;
  var selectedUid = null;         // current page
  var selectedObj = null;         // { obj, el, pageEl }
  var zoom = 1;
  var signatures = [];
  var formValues = {};            // AcroForm field name -> value (string, or "Off"/onValue)
  var formFieldCount = 0;         // total fillable widgets across the doc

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

  function showToast(msg) { toast.textContent = msg; toast.classList.add("show"); clearTimeout(showToast._t); showToast._t = setTimeout(function () { toast.classList.remove("show"); }, 1900); }

  // ---------------------------------------------------------------- bootstrap
  function boot(context) {
    ctx = context || { scopes: [] };
    canSync = !!(window.PilotBPM && ctx.scopes && ctx.scopes.indexOf("applet_storage") !== -1);
    if (window.PilotBPM && ctx.scopes && ctx.scopes.indexOf("read_current_user") !== -1) {
      window.PilotBPM.request("read_current_user").then(function (u) {
        if (u && u.name) { $("who").textContent = "Signed in as " + u.name; if (!sigName.value) sigName.value = u.name; }
      }).catch(function () {});
    }
    Store.get("signatures").then(function (list) { signatures = Array.isArray(list) ? list : []; });
  }
  if (window.PilotBPM && typeof window.PilotBPM.ready === "function") window.PilotBPM.ready(boot);
  else boot({ scopes: [] });

  // ---------------------------------------------------------------- menus + actions
  document.querySelectorAll("[data-menu]").forEach(function (menu) {
    menu.querySelector("button").addEventListener("click", function (e) {
      e.stopPropagation();
      var wasOpen = menu.classList.contains("open");
      document.querySelectorAll("[data-menu].open").forEach(function (m) { m.classList.remove("open"); });
      if (!wasOpen) menu.classList.add("open");
    });
  });
  document.addEventListener("click", function () { document.querySelectorAll("[data-menu].open").forEach(function (m) { m.classList.remove("open"); }); });

  document.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-act]");
    if (!btn) return;
    var menu = btn.closest("[data-menu]");
    if (menu) menu.classList.remove("open");
    doAction(btn.getAttribute("data-act"));
  });

  function hasDoc() { return model.length > 0; }
  function setEnabled() {
    var on = hasDoc();
    document.querySelectorAll("[data-need]").forEach(function (el) {
      if (el.tagName === "BUTTON" && el.classList.contains("btn")) el.disabled = !on;
      el.classList.toggle("is-off", !on);
    });
  }

  function doAction(act) {
    switch (act) {
      case "open": fileInput.click(); break;
      case "insertPdf": insertInput.click(); break;
      case "download": exportPdf().catch(function (e) { console.error(e); showToast("Export failed: " + (e && e.message ? e.message : e)); }); break;
      case "pagePng": downloadPagePng(); break;
      case "extract": extractPage(); break;
      case "text": addText(); break;
      case "sig": openSigModal(); break;
      case "image": imgInput.click(); break;
      case "deleteObj": if (selectedObj) removeSelectedObj(); break;
      case "zoomIn": setZoom(zoom + 0.2); break;
      case "zoomOut": setZoom(zoom - 0.2); break;
      case "zoomReset": setZoom(1); break;
      case "toggleThumbs": thumbs.classList.toggle("hidden"); break;
      case "insertBlank": insertBlank(); break;
      case "duplicate": duplicatePage(); break;
      case "rotate": rotatePage(); break;
      case "movePrev": movePage(-1); break;
      case "moveNext": movePage(1); break;
      case "deletePage": deletePage(); break;
      case "about": $("aboutModal").classList.add("open"); break;
    }
  }
  $("aboutClose").addEventListener("click", function () { $("aboutModal").classList.remove("open"); });

  document.addEventListener("keydown", function (e) {
    if (e.target.isContentEditable || e.target.tagName === "INPUT") {
      if (e.key === "Escape") e.target.blur();
      return;
    }
    var mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); doAction("download"); }
    else if (mod && (e.key === "=" || e.key === "+")) { e.preventDefault(); doAction("zoomIn"); }
    else if (mod && e.key === "-") { e.preventDefault(); doAction("zoomOut"); }
    else if (mod && e.key === "0") { e.preventDefault(); doAction("zoomReset"); }
    else if ((e.key === "Delete" || e.key === "Backspace") && selectedObj) { e.preventDefault(); removeSelectedObj(); }
  });

  // ---------------------------------------------------------------- load / sources
  fileInput.addEventListener("change", function (e) { if (e.target.files[0]) openPdf(e.target.files[0]); fileInput.value = ""; });
  insertInput.addEventListener("change", function (e) { if (e.target.files[0]) insertPdfFile(e.target.files[0]); insertInput.value = ""; });
  stage.addEventListener("dragover", function (e) { e.preventDefault(); });
  stage.addEventListener("drop", function (e) { e.preventDefault(); var f = e.dataTransfer.files[0]; if (f && f.type === "application/pdf") openPdf(f); });
  stage.addEventListener("mousedown", function (e) { if (e.target === stage) deselectObj(); });

  function readBytes(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(new Uint8Array(r.result)); };
      r.onerror = reject;
      r.readAsArrayBuffer(file);
    });
  }
  function addSource(bytes) {
    var id = "s" + ++srcSeq;
    sources[id] = { bytes: bytes, pdfjs: pdfjsLib.getDocument({ data: bytes.slice(0) }).promise };
    return id;
  }

  function openPdf(file) {
    readBytes(file).then(function (bytes) {
      var id = addSource(bytes);
      return sources[id].pdfjs.then(function (doc) {
        model = []; overlays = {}; selectedUid = null; selectedObj = null;
        formValues = {}; formFieldCount = 0;
        for (var i = 0; i < doc.numPages; i++) model.push({ uid: "p" + ++uidSeq, srcId: id, srcIndex: i, rotation: 0 });
        selectedUid = model[0] && model[0].uid;
        if (emptyState) emptyState.style.display = "none";
        setEnabled();
        return renderAll();
      });
    }).then(function () { showToast("Loaded " + model.length + " page" + (model.length > 1 ? "s" : "")); })
      .catch(function (e) { console.error(e); showToast("Could not open PDF"); });
  }

  function insertPdfFile(file) {
    if (!hasDoc()) return openPdf(file);
    readBytes(file).then(function (bytes) {
      var id = addSource(bytes);
      return sources[id].pdfjs.then(function (doc) {
        var at = currentIndex() + 1;
        var entries = [];
        for (var i = 0; i < doc.numPages; i++) entries.push({ uid: "p" + ++uidSeq, srcId: id, srcIndex: i, rotation: 0 });
        model.splice.apply(model, [at, 0].concat(entries));
        return renderAll();
      });
    }).then(function () { showToast("Inserted pages"); }).catch(function (e) { console.error(e); showToast("Could not insert PDF"); });
  }

  // ---------------------------------------------------------------- rendering
  function baseScale() { return Math.min(900, Math.max(360, stage.clientWidth - 56)) / 612; }

  // Render one model page to a fresh canvas at the given scale. Resolves with
  // { canvas, viewport, page } — viewport/page are null for blank pages.
  // `docOverride` lets the exporter render from a flattened pdf.js doc so baked
  // form values appear in rasterized pages.
  function renderEntryCanvas(entry, scale, docOverride) {
    if (entry.srcId === "blank") {
      var c = document.createElement("canvas");
      c.width = Math.round(LETTER.w * scale); c.height = Math.round(LETTER.h * scale);
      var g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
      return Promise.resolve({ canvas: c, viewport: null, page: null });
    }
    var docP = docOverride ? Promise.resolve(docOverride) : sources[entry.srcId].pdfjs;
    return docP.then(function (doc) {
      return doc.getPage(entry.srcIndex + 1).then(function (page) {
        var rotation = ((page.rotate || 0) + entry.rotation) % 360;
        var viewport = page.getViewport({ scale: scale, rotation: rotation });
        var c = document.createElement("canvas");
        c.width = Math.ceil(viewport.width); c.height = Math.ceil(viewport.height);
        return page.render({ canvasContext: c.getContext("2d"), viewport: viewport }).promise.then(function () { return { canvas: c, viewport: viewport, page: page }; });
      });
    });
  }

  function currentIndex() { var i = model.findIndex(function (m) { return m.uid === selectedUid; }); return i < 0 ? 0 : i; }

  function renderAll() {
    var scale = baseScale() * zoom;
    Array.prototype.slice.call(stage.querySelectorAll(".page")).forEach(function (p) { p.remove(); });
    thumbs.innerHTML = "";
    selectedObj = null; hideTextCtl(); formFieldCount = 0;
    if (!hasDoc()) { if (emptyState) emptyState.style.display = ""; return Promise.resolve(); }

    var chain = Promise.resolve();
    model.forEach(function (entry, idx) {
      chain = chain.then(function () {
        return renderEntryCanvas(entry, scale).then(function (res) {
          var canvas = res.canvas;
          var pageEl = document.createElement("div");
          pageEl.className = "page"; pageEl.dataset.uid = entry.uid;
          pageEl.style.width = canvas.width + "px"; pageEl.style.height = canvas.height + "px";
          pageEl.appendChild(canvas);
          var layer = document.createElement("div"); layer.className = "layer"; pageEl.appendChild(layer);
          pageEl.addEventListener("mousedown", function (e) { if (e.target === pageEl || e.target === canvas || e.target === layer) { selectedUid = entry.uid; deselectObj(); markActiveThumb(); } });
          stage.appendChild(pageEl);
          if (res.page && res.viewport) buildFields(entry, res.page, res.viewport, layer);
          (overlays[entry.uid] || []).forEach(function (o) { buildObjEl(o, entry.uid, layer, canvas.width, canvas.height); });
          buildThumb(entry, idx);
        });
      });
    });
    return chain.then(function () { markActiveThumb(); updateZoomLabel(); updateFormInfo(); });
  }

  function buildThumb(entry, idx) {
    var t = document.createElement("div"); t.className = "thumb"; t.dataset.uid = entry.uid; t.draggable = true;
    var holder = document.createElement("div");
    t.appendChild(holder);
    var num = document.createElement("div"); num.className = "pnum"; num.textContent = idx + 1; t.appendChild(num);
    var acts = document.createElement("div"); acts.className = "acts";
    acts.appendChild(thumbBtn("M9 4v16m6-16v16M5 8l-2 2 2 2M19 16l2-2-2-2", "Rotate", function (e) { e.stopPropagation(); selectedUid = entry.uid; rotatePage(); }));
    acts.appendChild(thumbBtn("M18 6 6 18M6 6l12 12", "Delete", function (e) { e.stopPropagation(); selectedUid = entry.uid; deletePage(); }));
    t.appendChild(acts);
    t.addEventListener("click", function () { selectedUid = entry.uid; markActiveThumb(); var pe = stage.querySelector('.page[data-uid="' + entry.uid + '"]'); if (pe) pe.scrollIntoView({ behavior: "smooth", block: "start" }); });
    // drag reorder
    t.addEventListener("dragstart", function (e) { e.dataTransfer.setData("text/uid", entry.uid); });
    t.addEventListener("dragover", function (e) { e.preventDefault(); t.classList.add("dragover"); });
    t.addEventListener("dragleave", function () { t.classList.remove("dragover"); });
    t.addEventListener("drop", function (e) {
      e.preventDefault(); t.classList.remove("dragover");
      var from = e.dataTransfer.getData("text/uid"); if (!from || from === entry.uid) return;
      var fi = model.findIndex(function (m) { return m.uid === from; });
      var ti = model.findIndex(function (m) { return m.uid === entry.uid; });
      if (fi < 0 || ti < 0) return;
      var moved = model.splice(fi, 1)[0]; model.splice(ti, 0, moved); renderAll();
    });
    thumbs.appendChild(t);
    renderEntryCanvas(entry, 0.18).then(function (r) { holder.innerHTML = ""; holder.appendChild(r.canvas); });
  }
  function thumbBtn(path, title, onClick) {
    var b = document.createElement("button"); b.title = title;
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="' + path + '"/></svg>';
    b.addEventListener("click", onClick); return b;
  }
  function markActiveThumb() {
    thumbs.querySelectorAll(".thumb").forEach(function (t) { t.classList.toggle("active", t.dataset.uid === selectedUid); });
  }

  // ---------------------------------------------------------------- fillable forms
  // We read the PDF's own AcroForm widgets via pdf.js getAnnotations() and render
  // native HTML inputs over them. Values live in `formValues` keyed by field
  // name; on export pdf-lib fills + flattens them (see buildExportSources).
  function updateFormInfo() {
    var el = $("formInfo");
    if (formFieldCount > 0) { el.style.display = ""; el.textContent = formFieldCount + " fillable field" + (formFieldCount === 1 ? "" : "s"); }
    else { el.style.display = "none"; }
  }

  function buildFields(entry, page, viewport, layer) {
    page.getAnnotations().then(function (annots) {
      var seen = {};
      annots.forEach(function (a) {
        if (a.subtype !== "Widget" || !a.fieldName) return;
        if (a.fieldType === "Btn" && a.pushButton) return;     // action buttons aren't fillable
        if (a.fieldType === "Sig") return;                      // digital signature fields unsupported
        formFieldCount++;
        var name = a.fieldName;
        if (!(name in formValues)) formValues[name] = seedValue(a);
        var r = viewport.convertToViewportRectangle(a.rect);
        var x = Math.min(r[0], r[2]), y = Math.min(r[1], r[3]);
        var w = Math.abs(r[2] - r[0]), h = Math.abs(r[3] - r[1]);
        var el = makeFieldEl(a, name, h);
        if (!el) return;
        el.style.left = x + "px"; el.style.top = y + "px"; el.style.width = w + "px"; el.style.height = h + "px";
        layer.appendChild(el);
        seen[name] = true;
      });
      if (Object.keys(seen).length) updateFormInfo();
    }).catch(function () {});
  }

  function seedValue(a) {
    if (a.fieldType === "Btn") {
      var on = a.exportValue || "On";
      var fv = a.fieldValue;
      if (a.checkBox) return (fv && fv !== "Off") ? on : "Off";
      return fv || "";                                          // radio: selected export value
    }
    if (Array.isArray(a.fieldValue)) return a.fieldValue[0] || "";
    return a.fieldValue != null ? String(a.fieldValue) : "";
  }

  function makeFieldEl(a, name, h) {
    var wrap = document.createElement("div"); wrap.className = "field";
    var fontPx = Math.max(8, Math.min(h * 0.62, 20));
    if (a.fieldType === "Tx") {
      var input = a.multiLine ? document.createElement("textarea") : document.createElement("input");
      if (!a.multiLine) input.type = "text";
      if (a.maxLen) input.maxLength = a.maxLen;
      input.value = formValues[name] || "";
      input.style.fontSize = fontPx + "px";
      input.addEventListener("input", function () { formValues[name] = input.value; });
      wrap.appendChild(input);
      return wrap;
    }
    if (a.fieldType === "Ch") {
      var sel = document.createElement("select"); sel.style.fontSize = fontPx + "px";
      var opts = a.options || [];
      var blank = document.createElement("option"); blank.value = ""; blank.textContent = "—"; sel.appendChild(blank);
      opts.forEach(function (o) {
        var op = document.createElement("option");
        op.value = (o.exportValue != null ? o.exportValue : o.displayValue) || "";
        op.textContent = o.displayValue || o.exportValue || "";
        sel.appendChild(op);
      });
      sel.value = formValues[name] || "";
      sel.addEventListener("change", function () { formValues[name] = sel.value; });
      wrap.appendChild(sel);
      return wrap;
    }
    if (a.fieldType === "Btn") {
      var on = a.exportValue || "On";
      var box = document.createElement("input");
      wrap.className = "field check";
      if (a.checkBox) {
        box.type = "checkbox"; box.checked = formValues[name] && formValues[name] !== "Off";
        box.addEventListener("change", function () { formValues[name] = box.checked ? on : "Off"; });
      } else {
        box.type = "radio"; box.name = "rg_" + name; box.value = on;
        box.checked = formValues[name] === on;
        box.addEventListener("change", function () { if (box.checked) formValues[name] = on; });
      }
      wrap.appendChild(box);
      return wrap;
    }
    return null;
  }

  // ---------------------------------------------------------------- overlays
  function buildObjEl(o, uid, layer, pw, ph) {
    o._uid = uid;
    var el = document.createElement("div"); el.className = "obj " + o.type;
    el.style.left = (o.lx * pw) + "px"; el.style.top = (o.ty * ph) + "px";
    if (o.type === "text") {
      var span = document.createElement("div"); span.className = "content";
      span.textContent = o.text || "Text";
      span.style.fontSize = (o.fontRatio * ph) + "px"; span.style.color = o.color || "#111111";
      el.appendChild(span);
      el.addEventListener("dblclick", function () { editText(el, span, o); });
    } else {
      var img = document.createElement("img"); img.src = o.dataUrl; el.appendChild(img);
      el.style.width = (o.wN * pw) + "px"; el.style.height = (o.hN * ph) + "px";
    }
    var rm = document.createElement("button"); rm.className = "remove"; rm.textContent = "\u00d7";
    rm.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
    rm.addEventListener("click", function (e) { e.stopPropagation(); deleteObj(o, uid); el.remove(); if (selectedObj && selectedObj.el === el) deselectObj(); });
    var handle = document.createElement("div"); handle.className = "handle";
    el.appendChild(rm); el.appendChild(handle);
    el.addEventListener("pointerdown", function (e) { startDrag(e, el, o, uid); });
    handle.addEventListener("pointerdown", function (e) { e.stopPropagation(); startResize(e, el, o, uid); });
    layer.appendChild(el);
    return el;
  }

  function pageDims(uid) { var pe = stage.querySelector('.page[data-uid="' + uid + '"]'); return pe ? { w: pe.offsetWidth, h: pe.offsetHeight, el: pe } : null; }

  function selectObj(el, o, uid) {
    deselectObj();
    selectedObj = { el: el, o: o, uid: uid };
    el.classList.add("selected");
    if (o.type === "text") showTextCtl(el, o); else hideTextCtl();
  }
  function deselectObj() {
    if (selectedObj) { selectedObj.el.classList.remove("selected"); var sp = selectedObj.el.querySelector(".content"); if (sp) selectedObj.el.classList.remove("editing"); }
    selectedObj = null; hideTextCtl();
  }
  function removeSelectedObj() { if (!selectedObj) return; deleteObj(selectedObj.o, selectedObj.uid); selectedObj.el.remove(); deselectObj(); }
  function deleteObj(o, uid) { overlays[uid] = (overlays[uid] || []).filter(function (x) { return x !== o; }); }

  function addOverlay(uid, o) { (overlays[uid] = overlays[uid] || []).push(o); var d = pageDims(uid); var layer = d && d.el.querySelector(".layer"); if (layer) return buildObjEl(o, uid, layer, d.w, d.h); return null; }

  function addText() {
    var uid = selectedUid || (model[0] && model[0].uid); if (!uid) return;
    var d = pageDims(uid); if (!d) return;
    var o = { id: ++objSeq, type: "text", lx: 0.12, ty: 0.12, fontRatio: 18 / d.h, color: fontColor.value, text: "Text" };
    var el = addOverlay(uid, o);
    if (el) { var span = el.querySelector(".content"); selectObj(el, o, uid); editText(el, span, o); }
  }

  imgInput.addEventListener("change", function (e) {
    var f = e.target.files[0]; imgInput.value = ""; if (!f) return;
    readDataUrl(f).then(function (dataUrl) {
      var im = new Image();
      im.onload = function () {
        var uid = selectedUid || (model[0] && model[0].uid); var d = pageDims(uid); if (!d) return;
        var wpx = Math.min(240, im.width); var hpx = wpx * (im.height / im.width);
        var o = { id: ++objSeq, type: "image", lx: 0.15, ty: 0.15, wN: wpx / d.w, hN: hpx / d.h, dataUrl: dataUrl };
        var el = addOverlay(uid, o); if (el) selectObj(el, o, uid);
      };
      im.src = dataUrl;
    });
  });
  function readDataUrl(f) { return new Promise(function (res) { var r = new FileReader(); r.onload = function () { res(r.result); }; r.readAsDataURL(f); }); }

  function editText(el, span, o) {
    el.classList.add("editing");
    span.setAttribute("contenteditable", "true"); span.focus();
    var range = document.createRange(); range.selectNodeContents(span);
    var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    span.addEventListener("blur", function () {
      span.setAttribute("contenteditable", "false"); el.classList.remove("editing");
      o.text = span.textContent;
      if (!o.text) { deleteObj(o, o._uid || selectedUid); el.remove(); }
    }, { once: true });
  }

  function startDrag(e, el, o, uid) {
    if (el.classList.contains("editing")) return;
    e.preventDefault(); selectObj(el, o, uid);
    var d = pageDims(uid); if (!d) return;
    var sx = e.clientX, sy = e.clientY, ol = parseFloat(el.style.left), ot = parseFloat(el.style.top);
    el.setPointerCapture(e.pointerId);
    function move(ev) { el.style.left = (ol + ev.clientX - sx) + "px"; el.style.top = (ot + ev.clientY - sy) + "px"; if (o.type === "text") positionTextCtl(el); }
    function up() {
      el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up);
      o.lx = parseFloat(el.style.left) / d.w; o.ty = parseFloat(el.style.top) / d.h;
    }
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up);
  }

  function startResize(e, el, o, uid) {
    e.preventDefault(); selectObj(el, o, uid);
    var d = pageDims(uid); if (!d) return;
    var sx = e.clientX, sw = el.offsetWidth, sh = el.offsetHeight;
    var span = el.querySelector(".content");
    var sFont = span ? parseFloat(span.style.fontSize) : 0;
    el.setPointerCapture(e.pointerId);
    function move(ev) {
      var dw = ev.clientX - sx;
      if (o.type === "text") { var f = Math.max(7, sFont + dw * 0.25); span.style.fontSize = f + "px"; o.fontRatio = f / d.h; if (fontSize) fontSize.value = Math.round(f); }
      else { var ratio = sh / sw, w = Math.max(24, sw + dw); el.style.width = w + "px"; el.style.height = (w * ratio) + "px"; o.wN = w / d.w; o.hN = (w * ratio) / d.h; }
    }
    function up() { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); }
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up);
  }

  // floating text controls
  function showTextCtl(el, o) { var span = el.querySelector(".content"); fontSize.value = Math.round(parseFloat(span.style.fontSize)); fontColor.value = (o.color && o.color[0] === "#") ? o.color : "#111111"; textCtl.style.display = "flex"; positionTextCtl(el); }
  function hideTextCtl() { textCtl.style.display = "none"; }
  function positionTextCtl(el) { var r = el.getBoundingClientRect(); textCtl.style.left = r.left + "px"; textCtl.style.top = Math.max(8, r.top - 44) + "px"; }
  fontSize.addEventListener("input", function () { if (selectedObj && selectedObj.o.type === "text") { var sp = selectedObj.el.querySelector(".content"); sp.style.fontSize = fontSize.value + "px"; var d = pageDims(selectedObj.uid); if (d) selectedObj.o.fontRatio = (+fontSize.value) / d.h; } });
  fontColor.addEventListener("input", function () { if (selectedObj && selectedObj.o.type === "text") { selectedObj.el.querySelector(".content").style.color = fontColor.value; selectedObj.o.color = fontColor.value; } });

  // ---------------------------------------------------------------- zoom
  function setZoom(z) { zoom = Math.min(3, Math.max(0.4, Math.round(z * 10) / 10)); updateZoomLabel(); renderAll(); }
  function updateZoomLabel() { $("zoomLvl").textContent = Math.round(zoom * 100) + "%"; }

  // ---------------------------------------------------------------- page ops
  function rotatePage() { var i = currentIndex(); model[i].rotation = (model[i].rotation + 90) % 360; renderAll(); }
  function deletePage() {
    if (model.length <= 1) { showToast("A document needs at least one page"); return; }
    var i = currentIndex(); var uid = model[i].uid; delete overlays[uid];
    model.splice(i, 1); selectedUid = model[Math.min(i, model.length - 1)].uid; renderAll();
  }
  function duplicatePage() {
    var i = currentIndex(); var src = model[i];
    var copy = { uid: "p" + ++uidSeq, srcId: src.srcId, srcIndex: src.srcIndex, rotation: src.rotation };
    model.splice(i + 1, 0, copy);
    if (overlays[src.uid]) overlays[copy.uid] = overlays[src.uid].map(function (o) { return Object.assign({}, o, { id: ++objSeq }); });
    renderAll();
  }
  function insertBlank() { var i = currentIndex(); model.splice(i + 1, 0, { uid: "p" + ++uidSeq, srcId: "blank", srcIndex: 0, rotation: 0 }); renderAll(); }
  function movePage(dir) {
    var i = currentIndex(), j = i + dir; if (j < 0 || j >= model.length) return;
    var m = model.splice(i, 1)[0]; model.splice(j, 0, m); renderAll();
  }

  // ---------------------------------------------------------------- signatures
  document.getElementById("sigCancel").addEventListener("click", function () { sigModal.classList.remove("open"); });
  var pctx, drawing = false, hasInk = false, ink = "#111827", bounds;
  var sigMode = "draw";
  // System font stacks that resolve to a handwriting/script look on most OSes,
  // with a generic `cursive`/`serif` fallback so something sensible always shows.
  var SIG_FONTS = [
    "'Segoe Script','Bradley Hand','Brush Script MT',cursive",
    "'Snell Roundhand','Apple Chancery','Brush Script MT',cursive",
    "'Lucida Handwriting','Monotype Corsiva','Comic Sans MS',cursive",
    "Georgia,'Times New Roman',serif",
  ];
  var selectedFont = 0;
  var sigNameEl = sigName, typePreview = $("typePreview"), fontGrid = $("fontGrid");

  function openSigModal() { sigModal.classList.add("open"); renderSavedSigs(); setupPad(); buildFontGrid(); updateTypePreview(); }

  function setSigMode(mode) {
    sigMode = mode;
    $("tabDraw").classList.toggle("active", mode === "draw");
    $("tabType").classList.toggle("active", mode === "type");
    $("drawPanel").classList.toggle("active", mode === "draw");
    $("typePanel").classList.toggle("active", mode === "type");
    $("clearPad").style.display = mode === "draw" ? "" : "none";
    if (mode === "type") updateTypePreview();
  }
  $("tabDraw").addEventListener("click", function () { setSigMode("draw"); });
  $("tabType").addEventListener("click", function () { setSigMode("type"); });

  function buildFontGrid() {
    fontGrid.innerHTML = "";
    SIG_FONTS.forEach(function (stack, i) {
      var b = document.createElement("button");
      b.textContent = (sigNameEl.value || "Signature").trim() || "Signature";
      b.style.fontFamily = stack; b.style.fontStyle = "italic";
      if (i === selectedFont) b.classList.add("active");
      b.addEventListener("click", function () { selectedFont = i; buildFontGrid(); updateTypePreview(); });
      fontGrid.appendChild(b);
    });
  }
  function updateTypePreview() {
    var text = (sigNameEl.value || "").trim();
    if (!text) { typePreview.innerHTML = '<span class="ph">Type your name above</span>'; return; }
    typePreview.textContent = text;
    typePreview.style.fontFamily = SIG_FONTS[selectedFont];
    typePreview.style.fontStyle = "italic";
    typePreview.style.color = ink;
  }
  sigNameEl.addEventListener("input", function () { if (sigMode === "type") { updateTypePreview(); buildFontGrid(); } });

  // Render typed text onto a tightly-cropped transparent canvas -> PNG, so it
  // flows through the same overlay/export path as a drawn signature.
  function typedDataUrl() {
    var text = (sigNameEl.value || "").trim();
    if (!text) return null;
    var fpx = 130, font = "italic 600 " + fpx + "px " + SIG_FONTS[selectedFont];
    var c = document.createElement("canvas"), g = c.getContext("2d");
    g.font = font;
    var m = g.measureText(text);
    var ascent = m.actualBoundingBoxAscent || fpx * 0.8;
    var descent = m.actualBoundingBoxDescent || fpx * 0.35;
    var padX = 28, padY = 22;
    var w = Math.max(40, Math.ceil(m.width) + padX * 2);
    var h = Math.ceil(ascent + descent) + padY * 2;
    c.width = w; c.height = h;
    g = c.getContext("2d");
    g.font = font; g.textBaseline = "alphabetic"; g.fillStyle = ink;
    g.fillText(text, padX, padY + ascent);
    return { dataUrl: c.toDataURL("image/png"), ratio: h / w };
  }
  function currentSignature() { return sigMode === "type" ? typedDataUrl() : trimmedDataUrl(); }
  function setupPad() {
    pad.width = pad.clientWidth * 2; pad.height = pad.clientHeight * 2;
    pctx = pad.getContext("2d"); pctx.scale(2, 2); pctx.lineWidth = 2.5; pctx.lineCap = "round"; pctx.lineJoin = "round";
    hasInk = false; padHint.style.display = "grid"; bounds = { minX: Infinity, minY: Infinity, maxX: 0, maxY: 0 };
  }
  function padPos(e) { var r = pad.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  pad.addEventListener("pointerdown", function (e) { drawing = true; pad.setPointerCapture(e.pointerId); var p = padPos(e); pctx.strokeStyle = ink; pctx.beginPath(); pctx.moveTo(p.x, p.y); track(p); });
  pad.addEventListener("pointermove", function (e) { if (!drawing) return; var p = padPos(e); pctx.lineTo(p.x, p.y); pctx.stroke(); track(p); hasInk = true; padHint.style.display = "none"; });
  pad.addEventListener("pointerup", function () { drawing = false; });
  function track(p) { bounds.minX = Math.min(bounds.minX, p.x); bounds.minY = Math.min(bounds.minY, p.y); bounds.maxX = Math.max(bounds.maxX, p.x); bounds.maxY = Math.max(bounds.maxY, p.y); }
  document.querySelectorAll(".swatch").forEach(function (s) { s.addEventListener("click", function () { document.querySelectorAll(".swatch").forEach(function (x) { x.classList.remove("active"); }); s.classList.add("active"); ink = s.getAttribute("data-ink"); updateTypePreview(); }); });
  document.getElementById("clearPad").addEventListener("click", setupPad);

  function trimmedDataUrl() {
    if (!hasInk) return null;
    var p2 = 12, x = Math.max(0, bounds.minX - p2), y = Math.max(0, bounds.minY - p2);
    var w = Math.min(pad.clientWidth, bounds.maxX + p2) - x, h = Math.min(pad.clientHeight, bounds.maxY + p2) - y;
    var out = document.createElement("canvas"); out.width = w * 2; out.height = h * 2;
    out.getContext("2d").drawImage(pad, x * 2, y * 2, w * 2, h * 2, 0, 0, w * 2, h * 2);
    return { dataUrl: out.toDataURL("image/png"), ratio: h / w };
  }
  function placeSignature(dataUrl, ratio) {
    var uid = selectedUid || (model[0] && model[0].uid); var d = pageDims(uid); if (!d) { showToast("Open a PDF first"); return; }
    var wpx = 200, hpx = wpx * (ratio || 0.4);
    var o = { id: ++objSeq, type: "sig", lx: 0.15, ty: 0.6, wN: wpx / d.w, hN: hpx / d.h, dataUrl: dataUrl };
    var el = addOverlay(uid, o); if (el) selectObj(el, o, uid);
  }
  document.getElementById("sigPlace").addEventListener("click", function () { var s = currentSignature(); if (!s) { showToast(sigMode === "type" ? "Type a signature first" : "Draw a signature first"); return; } placeSignature(s.dataUrl, s.ratio); sigModal.classList.remove("open"); });
  document.getElementById("sigSave").addEventListener("click", function () {
    var s = currentSignature(); if (!s) { showToast(sigMode === "type" ? "Type a signature first" : "Draw a signature first"); return; }
    var sig = { id: "s" + Date.now(), name: (sigName.value || "Signature").trim(), dataUrl: s.dataUrl, ratio: s.ratio };
    signatures.unshift(sig); if (signatures.length > 12) signatures = signatures.slice(0, 12);
    Store.set("signatures", signatures).then(function () { showToast(canSync ? "Saved to your signatures" : "Saved on this device"); });
    placeSignature(s.dataUrl, s.ratio); sigModal.classList.remove("open");
  });
  function renderSavedSigs() {
    savedSigs.innerHTML = "";
    if (!signatures.length) { savedSigs.innerHTML = '<div style="grid-column:1/-1;font-size:12px;color:var(--muted)">No saved signatures yet.</div>'; return; }
    signatures.forEach(function (sig) {
      var c = document.createElement("div"); c.className = "sc";
      var img = document.createElement("img"); img.src = sig.dataUrl; c.appendChild(img);
      var n = document.createElement("div"); n.className = "n"; n.textContent = sig.name; c.appendChild(n);
      var x = document.createElement("div"); x.className = "x"; x.textContent = "\u00d7";
      x.addEventListener("click", function (e) { e.stopPropagation(); signatures = signatures.filter(function (z) { return z.id !== sig.id; }); Store.set("signatures", signatures); renderSavedSigs(); });
      c.appendChild(x);
      c.addEventListener("click", function () { placeSignature(sig.dataUrl, sig.ratio); sigModal.classList.remove("open"); });
      savedSigs.appendChild(c);
    });
  }

  // ---------------------------------------------------------------- export
  var EXPORT_SCALE = 2;

  function compositeOverlays(canvas, ovs) {
    var g = canvas.getContext("2d"); g.textBaseline = "top";
    var done = [];
    ovs.forEach(function (o) {
      if (o.type === "text") {
        var fpx = o.fontRatio * canvas.height;
        g.font = fpx + "px Helvetica, Arial, sans-serif"; g.fillStyle = o.color || "#111111";
        g.fillText(o.text || "", o.lx * canvas.width + 4, o.ty * canvas.height + 2);
      } else {
        done.push(new Promise(function (res) {
          var im = new Image();
          im.onload = function () { g.drawImage(im, o.lx * canvas.width, o.ty * canvas.height, o.wN * canvas.width, o.hN * canvas.height); res(); };
          im.onerror = function () { res(); };
          im.src = o.dataUrl;
        }));
      }
    });
    return Promise.all(done);
  }

  function bytesToImg(out, dataUrl) { var b64 = dataUrl.split(",")[1], bin = atob(b64), arr = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i); return dataUrl.indexOf("image/png") !== -1 ? out.embedPng(arr) : out.embedJpg(arr); }

  // Bakes the current form values into each source: loads a fresh pdf-lib copy,
  // fills the AcroForm, flattens it (so values become page content), then exposes
  // BOTH a flattened pdf-lib doc (for vector copy) and a flattened pdf.js doc
  // (so rasterized pages also show the values). Sources without forms pass
  // through unchanged. Returns srcId -> { lib, pdfjs }.
  function buildExportSources() {
    var ids = {};
    model.forEach(function (m) { if (m.srcId !== "blank") ids[m.srcId] = true; });
    var map = {};
    return Object.keys(ids).reduce(function (p, id) {
      return p.then(function () {
        return PDFLib.PDFDocument.load(sources[id].bytes).then(function (lib) {
          return applyFormValues(lib).then(function () {
            return lib.save().then(function (bytes) {
              return pdfjsLib.getDocument({ data: bytes.slice(0) }).promise.then(function (pdoc) {
                map[id] = { lib: lib, pdfjs: pdoc };
              });
            });
          });
        });
      });
    }, Promise.resolve()).then(function () { return map; });
  }

  function applyFormValues(lib) {
    return Promise.resolve().then(function () {
      var form;
      try { form = lib.getForm(); } catch (e) { return; }
      var fields;
      try { fields = form.getFields(); } catch (e) { return; }
      if (!fields || !fields.length) return;
      fields.forEach(function (f) {
        var name; try { name = f.getName(); } catch (e) { return; }
        if (!(name in formValues)) return;
        var v = formValues[name];
        try {
          if (f instanceof PDFLib.PDFTextField) f.setText(v == null ? "" : String(v));
          else if (f instanceof PDFLib.PDFCheckBox) { if (v && v !== "Off") f.check(); else f.uncheck(); }
          else if (f instanceof PDFLib.PDFDropdown) { if (v) f.select(String(v)); }
          else if (f instanceof PDFLib.PDFOptionList) { if (v) f.select(String(v)); }
          else if (f instanceof PDFLib.PDFRadioGroup) { if (v) f.select(String(v)); }
        } catch (e) { /* keep going; one bad field shouldn't sink the export */ }
      });
      try { form.flatten(); } catch (e) { console.warn("Form flatten failed:", e); }
    });
  }

  function exportPdf() {
    if (!hasDoc()) return Promise.resolve();
    deselectObj();
    showToast("Building PDF…");
    var out, exp;
    return buildExportSources().then(function (map) {
      exp = map;
      return PDFLib.PDFDocument.create();
    }).then(function (doc) {
      out = doc;
      var chain = Promise.resolve();
      model.forEach(function (entry) {
        var ovs = overlays[entry.uid] || [];
        chain = chain.then(function () {
          if (ovs.length === 0) return addVectorPage(out, entry, exp);
          return addRasterPage(out, entry, ovs, exp);
        });
      });
      return chain;
    }).then(function () {
      return out.save();
    }).then(function (bytes) {
      var blob = new Blob([bytes], { type: "application/pdf" });
      triggerDownload(blob, "edited.pdf");
      showToast("Downloaded edited.pdf");
    });
  }

  function addVectorPage(out, entry, exp) {
    if (entry.srcId === "blank") { out.addPage([LETTER.w, LETTER.h]); return Promise.resolve(); }
    var src = exp[entry.srcId].lib;
    return out.copyPages(src, [entry.srcIndex]).then(function (copied) {
      var page = copied[0];
      if (entry.rotation) { var cur = page.getRotation().angle || 0; page.setRotation(PDFLib.degrees((cur + entry.rotation) % 360)); }
      out.addPage(page);
    });
  }

  function addRasterPage(out, entry, ovs, exp) {
    var docOverride = entry.srcId !== "blank" && exp[entry.srcId] ? exp[entry.srcId].pdfjs : null;
    return renderEntryCanvas(entry, EXPORT_SCALE, docOverride).then(function (res) {
      var canvas = res.canvas;
      return compositeOverlays(canvas, ovs).then(function () {
        var dataUrl = canvas.toDataURL("image/png");
        return bytesToImg(out, dataUrl).then(function (img) {
          var wpt = canvas.width / EXPORT_SCALE, hpt = canvas.height / EXPORT_SCALE;
          var page = out.addPage([wpt, hpt]);
          page.drawImage(img, { x: 0, y: 0, width: wpt, height: hpt });
        });
      });
    });
  }

  function downloadPagePng() {
    if (!hasDoc()) return;
    var entry = model[currentIndex()]; var ovs = overlays[entry.uid] || [];
    buildExportSources().then(function (exp) {
      var docOverride = entry.srcId !== "blank" && exp[entry.srcId] ? exp[entry.srcId].pdfjs : null;
      return renderEntryCanvas(entry, EXPORT_SCALE, docOverride).then(function (res) {
        return compositeOverlays(res.canvas, ovs).then(function () {
          res.canvas.toBlob(function (blob) { triggerDownload(blob, "page-" + (currentIndex() + 1) + ".png"); showToast("Downloaded PNG"); }, "image/png");
        });
      });
    }).catch(function (e) { console.error(e); showToast("PNG export failed"); });
  }

  function extractPage() {
    if (!hasDoc()) return;
    var entry = model[currentIndex()]; var ovs = overlays[entry.uid] || [];
    showToast("Extracting page…");
    var exp;
    buildExportSources().then(function (map) {
      exp = map;
      return PDFLib.PDFDocument.create();
    }).then(function (out) {
      var add = ovs.length === 0 ? addVectorPage(out, entry, exp) : addRasterPage(out, entry, ovs, exp);
      return add.then(function () { return out.save(); });
    }).then(function (bytes) {
      triggerDownload(new Blob([bytes], { type: "application/pdf" }), "page-" + (currentIndex() + 1) + ".pdf");
      showToast("Extracted page " + (currentIndex() + 1));
    }).catch(function (e) { console.error(e); showToast("Extract failed"); });
  }

  function triggerDownload(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a"); a.href = url; a.download = name; a.rel = "noopener";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  setEnabled();
})();
