
(() => {
    "use strict";

    const STORAGE_KEY = "lucid_whiteboard_org_v2";

    const DEFAULT_NODE_W = 360;
    const DEFAULT_NODE_H = 140;

    const NODE_TEXT_MAJOR = "Tâches majeure";
    const NODE_TEXT_MINOR = "Tache mineur";

    const svgNS = "http://www.w3.org/2000/svg";

    function uid(prefix) {
        return `${prefix}_${Math.random().toString(16).slice(2)}_${Date.now().toString(16)}`;
    }

    function clamp(v, min, max) {
        return Math.max(min, Math.min(max, v));
    }

    function shallowClone(obj) {
        return { ...obj };
    }

    class WhiteboardOrgApp {
        constructor() {
            this.canvasEl = document.getElementById("canvas");
            // allow canvas to receive keyboard focus (prevents Space triggering last clicked button)
            if (this.canvasEl && !this.canvasEl.hasAttribute("tabindex")) this.canvasEl.tabIndex = 0;
            this.viewportEl = document.getElementById("viewport");
            this.nodesLayerEl = document.getElementById("nodesLayer");
            this.edgesSvgEl = document.getElementById("edgesLayer");

            this.contextMenuEl = document.getElementById("contextMenu");
            this.contextMenuWorld = null;

            this.btnSelect = document.getElementById("btnSelect");
            this.btnConnect = document.getElementById("btnConnect");
            this.btnUndo = document.getElementById("btnUndo");
            this.btnAddNode = document.getElementById("btnAddNode");
            this.btnAddChild = document.getElementById("btnAddChild");
            this.btnLayout = document.getElementById("btnLayout");
            this.btnDelete = document.getElementById("btnDelete");
            this.btnReset = document.getElementById("btnReset");
            this.btnZoomIn = document.getElementById("btnZoomIn");
            this.btnZoomOut = document.getElementById("btnZoomOut");
            this.btnFit = document.getElementById("btnFit");
            this.btnExportPng = document.getElementById("btnExportPng");

            this.mode = "select"; // "select" | "connect"
            this.connectFrom = null;
            this.connectPreviewEndWorld = null; // {x,y} in world coords while connecting
            this.connectPreviewPathEl = null;   // SVG <path> for live preview

            this.nodes = new Map(); // id -> {id,x,y,w,h,text,kind,status}
            this.edges = new Map(); // id -> {id,from,to,createdAt}

            this.selection = new Set();
            this.nodeEls = new Map();
            this.edgeEls = new Map();

            this.transform = { tx: 0, ty: 0, scale: 1 };

            this.drag = null; // {kind:'pan'|'node', startClient, startTransform, startPositions}
            this.spaceDown = false;

            this.spawnIds = new Set();

            // Undo history (snapshots of nodes/edges/transform)
            this.history = [];
            this.historyLimit = 60;
            this._historyLastSig = "";
            this._isRestoring = false;

            // marquee selection
            this.marquee = null;
            this.marqueeEl = this._ensureMarqueeEl();

            // Edge mask
            this.edgeGroupEl = null;
            this.maskEl = null;
            this.maskBaseRectEl = null;
            this.maskNodeRects = new Map();

            this._bind();
            this._ensureEdgeMask();
            this._load();
            this._initHistory();

            this._applyTransform();
            this._renderAll();
            this._updateToolbar();
            this._closeContextMenu();
        }

        /* ---------- Bindings ---------- */

        _clearDomSelection() {
            const sel = window.getSelection?.();
            if (sel && sel.rangeCount) sel.removeAllRanges();
        }

        _bind() {
            this.btnSelect.addEventListener("click", () => this.setMode("select"));
            this.btnConnect.addEventListener("click", () => this.setMode("connect"));
            this.btnUndo?.addEventListener("click", () => this.undo());

            this.btnAddNode.addEventListener("click", () => this.addNodeAtCenter());
            this.btnAddChild.addEventListener("click", () => this.addChildFromSelection());
            this.btnLayout.addEventListener("click", () => this.autoLayout());

            this.btnDelete.addEventListener("click", () => this.deleteSelection());
            this.btnReset.addEventListener("click", () => this.reset());

            this.btnZoomIn.addEventListener("click", () => this.zoomBy(1.15, this._canvasCenterClient()));
            this.btnZoomOut.addEventListener("click", () => this.zoomBy(1 / 1.15, this._canvasCenterClient()));
            this.btnFit.addEventListener("click", () => this.fitToContent());

            this.btnExportPng.addEventListener("click", () => this.exportPng());

            // Toolbar: prevent "sticky" focus after mouse clicks (Space would re-trigger the focused button)
            const toolbarEl = document.querySelector(".toolbar");
            if (toolbarEl) {
                toolbarEl.addEventListener("mousedown", (e) => {
                    const btn = e.target.closest("button");
                    if (btn) e.preventDefault();
                });

                toolbarEl.addEventListener("click", (e) => {
                    const btn = e.target.closest("button");
                    if (!btn) return;
                    btn.blur();
                    this._focusCanvas();
                });
            }


            this.canvasEl.addEventListener("pointerdown", (e) => this._onCanvasPointerDown(e));
            window.addEventListener("pointermove", (e) => this._onPointerMove(e));
            window.addEventListener("pointerup", () => this._onPointerUp());

            this.canvasEl.addEventListener("wheel", (e) => this._onWheel(e), { passive: false });

            // dblclick canvas -> open context menu (do NOT create a node)
            this.canvasEl.addEventListener("dblclick", (e) => this._onCanvasDblClick(e));

            // right click -> context menu
            this.canvasEl.addEventListener("contextmenu", (e) => this._onCanvasContextMenu(e));

            // context menu actions
            this.contextMenuEl.addEventListener("click", (e) => this._onContextMenuClick(e));
            this.contextMenuEl.addEventListener("pointerdown", (e) => e.stopPropagation());

            window.addEventListener("keydown", (e) => this._onKeyDown(e));
            window.addEventListener("keyup", (e) => {
                if (e.key === " ") this.spaceDown = false;
            });

            window.addEventListener("resize", () => this._renderAll());

            // close menu on outside click
            window.addEventListener("pointerdown", (e) => {
                if (this.contextMenuEl.hidden) return;
                if (!e.target.closest("#contextMenu")) this._closeContextMenu();
            });
        }

        /* ---------- Mode ---------- */

        setMode(mode) {
            this.mode = mode;
            this.connectFrom = null;
            this.connectPreviewEndWorld = null;
            this._updateToolbar();
            this._renderEdges();
            this._save();
        }

        _updateToolbar() {
            const isSelect = this.mode === "select";
            this.btnSelect.classList.toggle("btn-primary", isSelect);
            this.btnConnect.classList.toggle("btn-primary", !isSelect);
            this.canvasEl.style.cursor = isSelect ? "default" : "crosshair";

            // keep your connect-mode visuals (no change in select mode)
            this.canvasEl.classList.toggle("mode-connect", !isSelect);
            this.canvasEl.dataset.modeHint = !isSelect
                ? (this.connectFrom ? "Clique une cible pour connecter (Esc annule)" : "Clique une source puis une cible (Esc annule)")
                : "";

            this._updateUndoButton();
        }

        /* ---------- Keyboard ---------- */

        _onKeyDown(e) {

            const ae = document.activeElement;
            if (ae?.isContentEditable) return;

            // IMPORTANT: ne jamais supprimer/shortcuts quand on édite un titre
            const isEditingTitle =
                ae && (ae.isContentEditable || ae.closest?.('.title[contenteditable="true"]'));

            if (isEditingTitle) return;

            // Undo (Ctrl+Z / Cmd+Z)
            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
                e.preventDefault();
                this.undo();
                return;
            }

            if (e.key === " ") this.spaceDown = true;

            if (e.key.toLowerCase() === "v") this.setMode("select");
            if (e.key.toLowerCase() === "c") this.setMode("connect");
            if (e.key.toLowerCase() === "n") this.addNodeAtCenter();

            if (e.key === "Tab") {
                e.preventDefault();
                this.addChildFromSelection();
            }

            if (e.key === "Escape") {
                this.connectFrom = null;
                this._closeContextMenu();
                this.setMode("select");
            }

            if (e.key === "Delete" || e.key === "Backspace") {
                e.preventDefault();
                this.deleteSelection();
            }
        }

        /* ---------- Pointer + wheel ---------- */

        _onCanvasPointerDown(e) {
            const target = e.target;
            const onNode = !!target.closest(".node");
            this._clearDomSelection();

            // Space+drag pan (or middle mouse)
            if (e.button === 1 || this.spaceDown) {
                e.preventDefault();
                this._startPan(e);
                return;
            }

            // click on empty canvas: start marquee (and clear selection if not additive)
            if (!onNode) {
                if (!e.shiftKey) this.clearSelection();
                if (this.mode === "connect") {
                    this.connectFrom = null;
                    this.connectPreviewEndWorld = null;
                }
                this._startMarquee(e);
                this._renderEdges();
                this._save();
            }
        }

        _onPointerMove(e) {
            if (this.marquee) {
                this._updateMarquee(e);
                return;
            }

            // connect-mode live preview (source -> cursor / hovered target)
            if (!this.drag && this.mode === "connect" && this.connectFrom) {
                this._updateConnectPreviewFromEvent(e);
            }

            if (!this.drag) return;

            if (this.drag.kind === "pan") {
                const dx = e.clientX - this.drag.startClient.x;
                const dy = e.clientY - this.drag.startClient.y;
                this.transform.tx = this.drag.startTransform.tx + dx;
                this.transform.ty = this.drag.startTransform.ty + dy;

                this._applyTransform();
                this._renderEdges();
                return;
            }

            if (this.drag.kind === "node") {
                const dx = (e.clientX - this.drag.startClient.x) / this.transform.scale;
                const dy = (e.clientY - this.drag.startClient.y) / this.transform.scale;

                for (const id of this.selection) {
                    const n = this.nodes.get(id);
                    const start = this.drag.startPositions.get(id);
                    if (!n || !start) continue;
                    n.x = start.x + dx;
                    n.y = start.y + dy;
                }

                this._renderNodes();
                this._renderEdges();
            }
        }

        _onPointerUp() {
            if (this.marquee) {
                this._finalizeMarquee();
                this._save();
                return;
            }
            this.drag = null;
            this._save();
        }

        _onWheel(e) {
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
            this.zoomBy(factor, { x: e.clientX, y: e.clientY });
        }

        _onCanvasDblClick(e) {
            if (e.target.closest(".node")) return;
            e.preventDefault();
            e.stopPropagation();
            this._clearDomSelection();              // <-- AJOUT
            this._openContextMenuAtClient(e.clientX, e.clientY);
        }

        _onCanvasContextMenu(e) {
            if (e.target.closest(".node")) return;
            e.preventDefault();
            e.stopPropagation();
            this._clearDomSelection();              // <-- AJOUT
            this._openContextMenuAtClient(e.clientX, e.clientY);
        }

        _startPan(e) {
            this.drag = {
                kind: "pan",
                startClient: { x: e.clientX, y: e.clientY },
                startTransform: shallowClone(this.transform),
            };
        }

        /* ---------- Marquee selection ---------- */

        _ensureMarqueeEl() {
            let el = this.canvasEl.querySelector(".marquee");
            if (!el) {
                el = document.createElement("div");
                el.className = "marquee";
                this.canvasEl.appendChild(el);
            }
            return el;
        }

        _startMarquee(e) {
            const startCanvas = this._clientToCanvas(e.clientX, e.clientY);

            this.marquee = {
                startClient: { x: e.clientX, y: e.clientY },
                startCanvas,
                additive: e.shiftKey,
                baseSelection: new Set(this.selection),
                active: false,
                thresholdPx: 5,
            };

            this.marqueeEl.style.display = "none";
            this.marqueeEl.style.left = `${startCanvas.x}px`;
            this.marqueeEl.style.top = `${startCanvas.y}px`;
            this.marqueeEl.style.width = `0px`;
            this.marqueeEl.style.height = `0px`;

            this.canvasEl.setPointerCapture?.(e.pointerId);
        }

        _updateMarquee(e) {
            if (!this.marquee) return;

            const dx = Math.abs(e.clientX - this.marquee.startClient.x);
            const dy = Math.abs(e.clientY - this.marquee.startClient.y);

            if (!this.marquee.active) {
                if (Math.max(dx, dy) < this.marquee.thresholdPx) return;
                this.marquee.active = true;
                this.marqueeEl.style.display = "block";
            }

            const cur = this._clientToCanvas(e.clientX, e.clientY);
            const s = this.marquee.startCanvas;

            const x = Math.min(s.x, cur.x);
            const y = Math.min(s.y, cur.y);
            const w = Math.abs(cur.x - s.x);
            const h = Math.abs(cur.y - s.y);

            this.marqueeEl.style.left = `${x}px`;
            this.marqueeEl.style.top = `${y}px`;
            this.marqueeEl.style.width = `${w}px`;
            this.marqueeEl.style.height = `${h}px`;

            const a = this._canvasToWorld(x, y);
            const b = this._canvasToWorld(x + w, y + h);

            const left = Math.min(a.x, b.x);
            const right = Math.max(a.x, b.x);
            const top = Math.min(a.y, b.y);
            const bottom = Math.max(a.y, b.y);

            const nextSel = this.marquee.additive ? new Set(this.marquee.baseSelection) : new Set();

            for (const n of this.nodes.values()) {
                const hit =
                    n.x < right &&
                    n.x + n.w > left &&
                    n.y < bottom &&
                    n.y + n.h > top;

                if (hit) nextSel.add(n.id);
            }

            this.selection = nextSel;
            this._renderNodes();
            this._renderEdges();
        }

        _finalizeMarquee() {
            const m = this.marquee;
            this.marquee = null;
            this.marqueeEl.style.display = "none";

            // if it was just a click (no drag), selection is already cleared in pointerdown
            if (!m?.active) {
                this._renderNodes();
                this._renderEdges();
                return;
            }

            this._renderNodes();
            this._renderEdges();
        }

        /* ---------- Context menu ---------- */

        _openContextMenuAtClient(clientX, clientY) {
            const canvasRect = this.canvasEl.getBoundingClientRect();
            const localX = clientX - canvasRect.left;
            const localY = clientY - canvasRect.top;

            const world = this._clientToWorld(clientX, clientY);
            this.contextMenuWorld = world;

            this.contextMenuEl.hidden = false;

            // clamp inside canvas
            const menuW = 260;
            const menuH = 98;
            const x = clamp(localX, 8, canvasRect.width - menuW - 8);
            const y = clamp(localY, 8, canvasRect.height - menuH - 8);

            this.contextMenuEl.style.left = `${x}px`;
            this.contextMenuEl.style.top = `${y}px`;
        }

        _closeContextMenu() {
            this.contextMenuEl.hidden = true;
            this.contextMenuWorld = null;
        }

        _onContextMenuClick(e) {
            const item = e.target.closest(".ctx-item");
            if (!item) return;
            const action = item.dataset.action;

            if (!this.contextMenuWorld) {
                this._closeContextMenu();
                return;
            }

            if (action === "insert-node") {
                this.createNode(
                    {
                        x: this.contextMenuWorld.x,
                        y: this.contextMenuWorld.y,
                        text: NODE_TEXT_MAJOR,
                        kind: "node",
                        status: "pending",
                    },
                    true
                );
            }

            if (action === "insert-child") {
                // same behavior as "+ Child": only if exactly one selected node
                if (this.selection.size === 1) {
                    const parentId = Array.from(this.selection)[0];
                    const childId = this.createNode(
                        {
                            x: this.contextMenuWorld.x,
                            y: this.contextMenuWorld.y,
                            text: NODE_TEXT_MINOR,
                            kind: "child",
                            status: "pending",
                        },
                        true
                    );
                    this.createEdge(parentId, childId);
                    this.autoLayout();
                }
            }

            this._closeContextMenu();
        }

        /* ---------- Pan/zoom math ---------- */

        _applyTransform() {
            const { tx, ty, scale } = this.transform;
            this.viewportEl.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
        }

        _clientToCanvas(clientX, clientY) {
            const r = this.canvasEl.getBoundingClientRect();
            return { x: clientX - r.left, y: clientY - r.top };
        }

        _canvasToWorld(xCanvas, yCanvas) {
            return {
                x: (xCanvas - this.transform.tx) / this.transform.scale,
                y: (yCanvas - this.transform.ty) / this.transform.scale,
            };
        }

        _clientToWorld(clientX, clientY) {
            const p = this._clientToCanvas(clientX, clientY);
            return this._canvasToWorld(p.x, p.y);
        }

        _worldToCanvas(xW, yW) {
            return {
                x: this.transform.tx + xW * this.transform.scale,
                y: this.transform.ty + yW * this.transform.scale,
            };
        }

        _canvasCenterClient() {
            const r = this.canvasEl.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }

        zoomBy(factor, clientPoint) {
            const prev = this.transform.scale;
            const next = clamp(prev * factor, 0.25, 2.6);

            const c = this._clientToCanvas(clientPoint.x, clientPoint.y);
            const wx = (c.x - this.transform.tx) / prev;
            const wy = (c.y - this.transform.ty) / prev;

            this.transform.scale = next;
            this.transform.tx = c.x - wx * next;
            this.transform.ty = c.y - wy * next;

            this._applyTransform();
            this._renderEdges();
            this._save();
        }

        fitToContent() {
            if (this.nodes.size === 0) return;

            let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
            for (const n of this.nodes.values()) {
                xMin = Math.min(xMin, n.x);
                yMin = Math.min(yMin, n.y);
                xMax = Math.max(xMax, n.x + n.w);
                yMax = Math.max(yMax, n.y + n.h);
            }

            const pad = 80;
            const worldW = (xMax - xMin) + pad * 2;
            const worldH = (yMax - yMin) + pad * 2;

            const r = this.canvasEl.getBoundingClientRect();
            const s = clamp(Math.min(r.width / worldW, r.height / worldH), 0.25, 2.2);

            this.transform.scale = s;
            this.transform.tx = -(xMin - pad) * s;
            this.transform.ty = -(yMin - pad) * s;

            this._applyTransform();
            this._renderEdges();
            this._save();
        }

        /* ---------- Nodes + edges actions ---------- */

        clearSelection() {
            this.selection.clear();
            this._renderNodes();
            this._renderEdges();
            this._save();
        }

        addNodeAtCenter() {
            const c = this._canvasCenterClient();
            const p = this._clientToWorld(c.x, c.y);
            this.createNode(
                { x: p.x, y: p.y, text: NODE_TEXT_MAJOR, kind: "node", status: "pending" },
                true
            );
        }

        addChildFromSelection() {
            if (this.selection.size !== 1) return;

            const parentId = Array.from(this.selection)[0];
            const parent = this.nodes.get(parentId);
            if (!parent) return;

            const childId = this.createNode(
                {
                    x: parent.x,
                    y: parent.y + parent.h + 140,
                    text: NODE_TEXT_MINOR,
                    kind: "child",
                    status: "pending",
                },
                true
            );

            this.createEdge(parentId, childId);
            this.autoLayout();
        }

        createNode({ x, y, text, meta, kind = "node", status = "pending" }, select = false) {
            const id = uid("node");
            const node = {
                id,
                x,
                y,
                w: DEFAULT_NODE_W,
                h: DEFAULT_NODE_H,
                text,
                meta: meta ?? "Double-clic pour éditer",
                kind,
                status,
            };
            this.nodes.set(id, node);

            this.spawnIds.add(id);

            if (select) {
                this.selection.clear();
                this.selection.add(id);
            }

            this._renderAll();
            this._save();
            return id;
        }

        createEdge(from, to) {
            if (!this.nodes.has(from) || !this.nodes.has(to)) return null;
            if (from === to) return null;

            // prevent exact duplicates
            for (const e of this.edges.values()) {
                if (e.from === from && e.to === to) return e.id;
            }

            const id = uid("edge");
            this.edges.set(id, { id, from, to, createdAt: Date.now() + Math.random() });
            return id;
        }

        deleteSelection() {
            if (this.selection.size === 0) return;
            const del = new Set(this.selection);

            for (const id of del) this.nodes.delete(id);

            for (const [eid, e] of this.edges) {
                if (del.has(e.from) || del.has(e.to)) this.edges.delete(eid);
            }

            this.selection.clear();
            if (this.connectFrom && del.has(this.connectFrom)) this.connectFrom = null;

            this._renderAll();
            this._save();
        }

        reset() {
            localStorage.removeItem(STORAGE_KEY);
            this.nodes.clear();
            this.edges.clear();
            this.selection.clear();
            this.connectFrom = null;
            this.mode = "select";
            this.transform = { tx: 0, ty: 0, scale: 1 };
            this.spawnIds.clear();
            this._initHistory();

            this._updateToolbar();
            this._applyTransform();
            this._renderAll();
            this._save();
        }

        /* ---------- Auto-layout ---------- */

        _primaryParentMap() {
            const parent = new Map();
            const edges = Array.from(this.edges.values())
                .filter((e) => this.nodes.has(e.from) && this.nodes.has(e.to))
                .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));

            for (const e of edges) {
                if (!parent.has(e.to)) parent.set(e.to, e.from);
            }
            return parent;
        }

        autoLayout() {
            if (this.nodes.size === 0) return;

            const parent = this._primaryParentMap();
            const childrenByParent = new Map();

            for (const [child, p] of parent) {
                if (!childrenByParent.has(p)) childrenByParent.set(p, []);
                childrenByParent.get(p).push(child);
            }
            for (const arr of childrenByParent.values()) arr.sort();

            const roots = Array.from(this.nodes.keys()).filter((id) => !parent.has(id));

            const gapX = 140;
            const gapY = 210;
            const widths = new Map();

            const buildTree = (id) => ({
                id,
                children: (childrenByParent.get(id) || []).map(buildTree),
            });

            const computeWidths = (t) => {
                const n = this.nodes.get(t.id);
                const selfW = n?.w ?? DEFAULT_NODE_W;

                if (!t.children.length) {
                    widths.set(t.id, selfW);
                    return selfW;
                }

                let total = 0;
                for (const c of t.children) total += computeWidths(c);
                total += gapX * (t.children.length - 1);
                total = Math.max(total, selfW);

                widths.set(t.id, total);
                return total;
            };

            const place = (t, xLeft, y, placed) => {
                const n = this.nodes.get(t.id);
                const selfW = n?.w ?? DEFAULT_NODE_W;
                const selfH = n?.h ?? DEFAULT_NODE_H;
                const subtreeW = widths.get(t.id) ?? selfW;

                const xCenter = xLeft + subtreeW / 2;
                placed.set(t.id, { x: xCenter - selfW / 2, y });

                let childX = xLeft;
                const childY = y + selfH + gapY;
                for (const c of t.children) {
                    const cw = widths.get(c.id) ?? selfW;
                    place(c, childX, childY, placed);
                    childX += cw + gapX;
                }
            };

            let cursorX = 140;
            const baseY = 120;

            for (const rootId of roots.sort()) {
                const tree = buildTree(rootId);
                computeWidths(tree);

                const placed = new Map();
                place(tree, cursorX, baseY, placed);

                for (const [id, pos] of placed) {
                    const n = this.nodes.get(id);
                    if (!n) continue;
                    n.x = pos.x;
                    n.y = pos.y;
                }

                cursorX += (widths.get(rootId) || DEFAULT_NODE_W) + 220;
            }

            this._renderAll();
            this._save();
        }

        /* ---------- Rendering ---------- */

        _renderAll() {
            this._renderNodes();
            this._renderEdges();
        }

        _createNodeEl(id) {
            const el = document.createElement("div");
            el.className = "node";
            el.dataset.id = id;

            el.innerHTML = `
        <div class="node-content">
          <div class="title" tabindex="0"></div>
          <div class="meta">Double-clic pour éditer</div>
          <div class="status-label" aria-hidden="true"></div>
        </div>

        <div class="node-actions">
          <div class="status-picker" aria-label="Statut">
            <div class="status-dot" data-status="urgent" title="Urgent"></div>
            <div class="status-dot" data-status="pending" title="En attente"></div>
            <div class="status-dot" data-status="done" title="Conclu"></div>
          </div>
          <div class="drag-handle" title="Déplacer"></div>
        </div>
      `;

            // status picker: prevent dragging/selecting
            const picker = el.querySelector(".status-picker");
            picker.addEventListener("pointerdown", (e) => {
                e.stopPropagation();
                e.preventDefault();
            });
            picker.addEventListener("click", (e) => {
                e.stopPropagation();
                const dot = e.target.closest(".status-dot");
                if (!dot) return;

                const nodeId = el.dataset.id;
                const n = this.nodes.get(nodeId);
                if (!n) return;

                n.status = dot.dataset.status || "pending";
                this._renderNodes();
                this._save();
            });

            // selection + drag (drag only via handle)
            el.addEventListener("pointerdown", (e) => {
                e.stopPropagation();

                const nodeId = el.dataset.id;
                const isHandle = !!e.target.closest(".drag-handle");

                const titleEl = el.querySelector(".title");
                const isEditing = titleEl?.getAttribute("contenteditable") === "true";
                if (isEditing && !isHandle) return;

                // connect mode: click to connect, no toggle/drag
                if (this.mode === "connect") {
                    this._onNodeConnectClick(nodeId);
                    this._updateToolbar();
                    return;
                }

                // click toggles selection; Shift toggles without clearing others
                if (e.shiftKey) {
                    if (this.selection.has(nodeId)) this.selection.delete(nodeId);
                    else this.selection.add(nodeId);
                } else {
                    if (isHandle) {
                        if (!this.selection.has(nodeId) || this.selection.size !== 1) {
                            this.selection.clear();
                            this.selection.add(nodeId);
                        }
                    } else {
                        if (this.selection.has(nodeId)) {
                            if (this.selection.size === 1) this.selection.clear();
                            else {
                                this.selection.clear();
                                this.selection.add(nodeId);
                            }
                        } else {
                            this.selection.clear();
                            this.selection.add(nodeId);
                        }
                    }
                }

                // no drag unless handle
                if (!isHandle) {
                    this._renderNodes();
                    this._renderEdges();
                    this._save();
                    return;
                }

                const startPositions = new Map();
                for (const sid of this.selection) {
                    const n = this.nodes.get(sid);
                    if (n) startPositions.set(sid, { x: n.x, y: n.y });
                }

                this.drag = {
                    kind: "node",
                    startClient: { x: e.clientX, y: e.clientY },
                    startPositions,
                };

                this._renderNodes();
                this._renderEdges();
            });

            // edit on dblclick node
            el.addEventListener("dblclick", (e) => {
                e.stopPropagation();
                e.preventDefault();
                this.drag = null;

                const nodeId = el.dataset.id;
                this.selection.clear();
                this.selection.add(nodeId);
                this._renderNodes();

                const field = e.target.closest(".meta") ? "meta" : "text";
                this._startEditing(el, nodeId, field);
            });

            return el;
        }

        _onNodeConnectClick(nodeId) {
            if (!this.connectFrom) {
                this.connectFrom = nodeId;
                this._renderEdges();
                this._save();
                return;
            }

            if (this.connectFrom === nodeId) {
                this.connectFrom = null;
                this._renderEdges();
                this._save();
                return;
            }

            const from = this.connectFrom;
            const to = nodeId;

            this.createEdge(from, to);
            this.connectFrom = null;
            this.setMode("select");

            this.selection.clear();
            this.selection.add(to);

            this._renderAll();
            this._save();
        }

        _startEditing(nodeEl, nodeId, field = "text") {
            const n = this.nodes.get(nodeId);
            if (!n) return;

            const cfg =
                field === "meta"
                    ? { selector: ".meta", prop: "meta", fallback: "Double-clic pour éditer" }
                    : {
                        selector: ".title",
                        prop: "text",
                        fallback: n.kind === "child" ? "Tache mineur" : "Tâches majeure",
                    };

            const targetEl = nodeEl.querySelector(cfg.selector);
            if (!targetEl) return;

            nodeEl.classList.add("editing");
            targetEl.setAttribute("contenteditable", "true");
            targetEl.setAttribute("spellcheck", "false");
            targetEl.spellcheck = false;
            targetEl.focus();

            const cancel = () => {
                targetEl.textContent = (n[cfg.prop] ?? cfg.fallback);
                targetEl.blur();
            };

            const commit = () => {
                const next = (targetEl.textContent || "").trim() || cfg.fallback;
                n[cfg.prop] = next;
                targetEl.blur();
            };

            const onKey = (e) => {
                e.stopPropagation(); // évite les raccourcis globaux (deleteSelection etc.)
                if (e.key === "Enter") {
                    e.preventDefault();
                    commit();
                }
                if (e.key === "Escape") {
                    e.preventDefault();
                    cancel();
                }
            };

            const onBlur = () => {
                targetEl.setAttribute("contenteditable", "false");
                targetEl.removeEventListener("keydown", onKey);
                targetEl.removeEventListener("blur", onBlur);
                nodeEl.classList.remove("editing");

                this._renderNodes();
                this._save();
            };

            targetEl.addEventListener("keydown", onKey);
            targetEl.addEventListener("blur", onBlur);

            const range = document.createRange();
            range.selectNodeContents(targetEl);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
        }

        _stopEditing(nodeEl, titleEl) {
            titleEl.removeAttribute("contenteditable");
            nodeEl.classList.remove("editing");
        }

        _statusLabelText(status) {
            if (status === "urgent") return "URGENT";
            if (status === "done") return "CONCLU";
            return "EN ATTENTE";
        }

        _playSpawnAnimation(el, kind) {
            const cls = kind === "child" ? "spawn-child" : "spawn-major";
            el.classList.remove("spawn-child", "spawn-major");
            void el.offsetWidth;
            el.classList.add(cls);

            const onEnd = () => {
                el.classList.remove("spawn-child", "spawn-major");
                el.removeEventListener("animationend", onEnd);
            };
            el.addEventListener("animationend", onEnd);
        }

        _renderNodes() {
            for (const n of this.nodes.values()) {
                if (!n.w || n.w < DEFAULT_NODE_W) n.w = DEFAULT_NODE_W;
                if (!n.h || n.h < DEFAULT_NODE_H) n.h = DEFAULT_NODE_H;
                if (!n.kind) n.kind = "node";
                if (!n.status) n.status = "pending";

                let el = this.nodeEls.get(n.id);
                if (!el) {
                    el = this._createNodeEl(n.id);
                    this.nodeEls.set(n.id, el);
                    this.nodesLayerEl.appendChild(el);
                }

                el.style.transform = `translate(${n.x}px, ${n.y}px)`;
                el.style.width = `${n.w}px`;
                el.style.minHeight = `${n.h}px`;

                el.classList.toggle("kind-child", n.kind === "child");
                el.classList.toggle("kind-node", n.kind !== "child");

                el.classList.toggle("status-urgent", n.status === "urgent");
                el.classList.toggle("status-pending", n.status === "pending");
                el.classList.toggle("status-done", n.status === "done");

                el.classList.toggle("selected", this.selection.has(n.id));

                // connect "source" outline (kept like your current behavior)
                if (this.mode === "connect" && this.connectFrom === n.id) {
                    el.style.outline = "2px solid rgba(96,165,250,.9)";
                    el.style.outlineOffset = "3px";
                } else {
                    el.style.outline = "";
                    el.style.outlineOffset = "";
                }

                const titleEl = el.querySelector(".title");
                if (titleEl && titleEl.textContent !== n.text) titleEl.textContent = n.text;

                const metaEl = el.querySelector(".meta");
                if (metaEl) {
                    const nextMeta = (n.meta ?? "Double-clic pour éditer");
                    if (metaEl.textContent !== nextMeta) metaEl.textContent = nextMeta;
                }

                const labelEl = el.querySelector(".status-label");
                if (labelEl) labelEl.textContent = this._statusLabelText(n.status);

                const dots = el.querySelectorAll(".status-dot");
                dots.forEach((d) => d.classList.toggle("is-active", d.dataset.status === n.status));

                // spawn animation (one-shot)
                if (this.spawnIds.has(n.id)) {
                    this.spawnIds.delete(n.id);
                    this._playSpawnAnimation(el, n.kind);
                }
            }

            for (const [id, el] of this.nodeEls) {
                if (!this.nodes.has(id)) {
                    el.remove();
                    this.nodeEls.delete(id);
                }
            }
        }

        /* ---------- Edges + mask (screen-space) ---------- */

        _ensureEdgeMask() {
            let defs = this.edgesSvgEl.querySelector("defs");
            if (!defs) {
                defs = document.createElementNS(svgNS, "defs");
                this.edgesSvgEl.appendChild(defs);
            }

            this.maskEl = defs.querySelector("#nodeMask");
            if (!this.maskEl) {
                this.maskEl = document.createElementNS(svgNS, "mask");
                this.maskEl.setAttribute("id", "nodeMask");
                this.maskEl.setAttribute("maskUnits", "userSpaceOnUse");
                this.maskEl.setAttribute("maskContentUnits", "userSpaceOnUse");
                defs.appendChild(this.maskEl);

                this.maskBaseRectEl = document.createElementNS(svgNS, "rect");
                this.maskBaseRectEl.setAttribute("fill", "white");
                this.maskEl.appendChild(this.maskBaseRectEl);

                this.edgeGroupEl = document.createElementNS(svgNS, "g");
                this.edgeGroupEl.setAttribute("mask", "url(#nodeMask)");
                this.edgesSvgEl.appendChild(this.edgeGroupEl);
            }

            if (!this.edgeGroupEl) {
                this.edgeGroupEl = this.edgesSvgEl.querySelector("g");
            }

            this._ensureConnectPreviewEl();
        }

        _ensureConnectPreviewEl() {
            if (this.connectPreviewPathEl && this.connectPreviewPathEl.isConnected) return;
            if (!this.edgeGroupEl) return;

            const p = document.createElementNS(svgNS, "path");
            p.classList.add("edge", "preview");
            p.style.display = "none";
            this.edgeGroupEl.appendChild(p);
            this.connectPreviewPathEl = p;
        }

        _updateConnectPreviewFromEvent(e) {
            // If hovering a node (other than source), snap preview to its top-center.
            const hoveredNodeEl = e.target?.closest?.(".node");
            if (hoveredNodeEl) {
                const hoverId = hoveredNodeEl.dataset.id;
                if (hoverId && hoverId !== this.connectFrom) {
                    const n = this.nodes.get(hoverId);
                    if (n) {
                        const handle = 10 * this.transform.scale;
                        this.connectPreviewEndWorld = { x: n.x + n.w / 2, y: n.y - handle };
                        this._updateConnectPreviewPath();
                        return;
                    }
                }
            }

            this.connectPreviewEndWorld = this._clientToWorld(e.clientX, e.clientY);
            this._updateConnectPreviewPath();
        }

        _updateConnectPreviewPath() {
            this._ensureConnectPreviewEl();
            const path = this.connectPreviewPathEl;
            if (!path) return;

            if (this.mode !== "connect" || !this.connectFrom || !this.connectPreviewEndWorld) {
                path.style.display = "none";
                path.removeAttribute("d");
                return;
            }

            const from = this.nodes.get(this.connectFrom);
            if (!from) {
                path.style.display = "none";
                path.removeAttribute("d");
                return;
            }

            const handle = 10 * this.transform.scale;

            // world coords
            const x1w = from.x + from.w / 2;
            const y1w = from.y + from.h;
            const x2w = this.connectPreviewEndWorld.x;
            const y2w = this.connectPreviewEndWorld.y;

            // screen coords
            const a = this._worldToCanvas(x1w, y1w + handle);
            const b = this._worldToCanvas(x2w, y2w);
            const midY = (a.y + b.y) / 2;

            path.setAttribute("d", `M ${a.x} ${a.y} V ${midY} H ${b.x} V ${b.y}`);
            // keep preview above existing edges
            this.edgeGroupEl?.appendChild(path);
            path.style.display = "";
        }

        _renderEdges() {
            const r = this.canvasEl.getBoundingClientRect();
            const w = Math.max(1, Math.floor(r.width));
            const h = Math.max(1, Math.floor(r.height));

            this.edgesSvgEl.setAttribute("viewBox", `0 0 ${w} ${h}`);
            this.edgesSvgEl.setAttribute("width", String(w));
            this.edgesSvgEl.setAttribute("height", String(h));

            this.maskBaseRectEl.setAttribute("x", "0");
            this.maskBaseRectEl.setAttribute("y", "0");
            this.maskBaseRectEl.setAttribute("width", String(w));
            this.maskBaseRectEl.setAttribute("height", String(h));

            // update mask rects for nodes (black = cut)
            const live = new Set();

            for (const n of this.nodes.values()) {
                const id = n.id;
                live.add(id);

                let rect = this.maskNodeRects.get(id);
                if (!rect) {
                    rect = document.createElementNS(svgNS, "rect");
                    rect.setAttribute("fill", "black");
                    this.maskEl.appendChild(rect);
                    this.maskNodeRects.set(id, rect);
                }

                const p = this._worldToCanvas(n.x, n.y);
                const sw = n.w * this.transform.scale;
                const sh = n.h * this.transform.scale;

                rect.setAttribute("x", String(p.x));
                rect.setAttribute("y", String(p.y));
                rect.setAttribute("width", String(sw));
                rect.setAttribute("height", String(sh));
                rect.setAttribute("rx", n.kind === "child" ? "22" : "18");
                rect.setAttribute("ry", n.kind === "child" ? "22" : "18");
            }

            for (const [id, rect] of this.maskNodeRects) {
                if (!live.has(id)) {
                    rect.remove();
                    this.maskNodeRects.delete(id);
                }
            }

            // edges
            const handle = 10 * this.transform.scale;

            for (const e of this.edges.values()) {
                const from = this.nodes.get(e.from);
                const to = this.nodes.get(e.to);
                if (!from || !to) continue;

                let path = this.edgeEls.get(e.id);
                if (!path) {
                    path = document.createElementNS(svgNS, "path");
                    path.classList.add("edge");
                    this.edgeEls.set(e.id, path);
                    this.edgeGroupEl.appendChild(path);
                }

                // world coords
                const x1w = from.x + from.w / 2;
                const y1w = from.y + from.h;
                const x2w = to.x + to.w / 2;
                const y2w = to.y;

                // screen coords
                const a = this._worldToCanvas(x1w, y1w + handle);
                const b = this._worldToCanvas(x2w, y2w - handle);

                const midY = (a.y + b.y) / 2;
                path.setAttribute("d", `M ${a.x} ${a.y} V ${midY} H ${b.x} V ${b.y}`);

                const focus = this.mode === "connect" && this.connectFrom === e.from;
                path.classList.toggle("focus", focus);
            }

            for (const [id, p] of this.edgeEls) {
                if (!this.edges.has(id)) {
                    p.remove();
                    this.edgeEls.delete(id);
                }
            }

            // live connector preview must track pan/zoom as well
            this._updateConnectPreviewPath();

            // update connect hint text
            if (this.mode === "connect") this._updateToolbar();
        }


        /* ---------- Undo ---------- */

        _historySnapshot() {
            const nodes = Array.from(this.nodes.values())
                .map((n) => ({ ...n }))
                .sort((a, b) => String(a.id).localeCompare(String(b.id)));

            const edges = Array.from(this.edges.values())
                .map((e) => ({ ...e }))
                .sort((a, b) => String(a.id).localeCompare(String(b.id)));

            const transform = { ...this.transform };
            return { nodes, edges, transform };
        }

        _historySignature(snap) {
            return JSON.stringify(snap);
        }

        _recordHistory() {
            if (this._isRestoring) return;

            const snap = this._historySnapshot();
            const sig = this._historySignature(snap);
            if (sig === this._historyLastSig) return;

            this.history.push(snap);
            if (this.history.length > this.historyLimit) this.history.shift();

            this._historyLastSig = sig;
            this._updateUndoButton();
        }

        _initHistory() {
            this.history = [];
            this._historyLastSig = "";
            this._recordHistory();
        }

        _updateUndoButton() {
            if (!this.btnUndo) return;
            this.btnUndo.disabled = this.history.length < 2;
        }

        undo() {
            if (this.history.length < 2) return;

            // Drop current state and restore previous
            this.history.pop();
            const prev = this.history[this.history.length - 1];
            if (!prev) return;

            this._isRestoring = true;
            try {
                this.nodes = new Map(prev.nodes.map((n) => [n.id, { ...n }]));
                this.edges = new Map(prev.edges.map((e) => [e.id, { ...e }]));
                this.transform = { ...prev.transform };

                this.selection.clear();
                this.connectFrom = null;
                this.connectPreviewEndWorld = null;

                this._applyTransform();
                this._renderAll();
                this._updateToolbar();

                // refresh signature + persist without re-recording
                this._historyLastSig = this._historySignature(this._historySnapshot());
                this._save();
            } finally {
                this._isRestoring = false;
                this._updateUndoButton();
            }
        }

        /* ---------- Persistence ---------- */


        _save() {
            this._recordHistory();
            const state = {
                nodes: Array.from(this.nodes.values()),
                edges: Array.from(this.edges.values()),
                selection: Array.from(this.selection),
                mode: this.mode,
                connectFrom: this.connectFrom,
                transform: this.transform,
            };
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        }

        _load() {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return;

            try {
                const s = JSON.parse(raw);
                this.nodes = new Map((s.nodes || []).map((n) => [n.id, n]));
                this.edges = new Map((s.edges || []).map((e) => [e.id, e]));
                this.selection = new Set(s.selection || []);
                this.mode = s.mode || "select";
                this.connectFrom = s.connectFrom || null;
                this.transform = s.transform || { tx: 0, ty: 0, scale: 1 };

                for (const e of this.edges.values()) {
                    if (typeof e.createdAt !== "number") e.createdAt = Date.now() + Math.random();
                }

                this._updateToolbar();
                this._applyTransform();
            } catch {
                localStorage.removeItem(STORAGE_KEY);
            }
        }

        /* ---------- Export PNG ---------- */

        async exportPng() {
            if (this.nodes.size === 0) return;

            try {
                const { svgText, width, height } = this._buildExportSvg({ padding: 90 });
                const scale = Math.min(3, Math.max(2, window.devicePixelRatio || 2));
                const pngDataUrl = await this._svgTextToPngDataUrl(svgText, width, height, scale);

                const date = new Date().toISOString().slice(0, 10);
                this._downloadDataUrl(pngDataUrl, `organigramme_${date}.png`);
            } catch (err) {
                console.error(err);
                alert("Export PNG impossible. Regarde la console (F12) pour le détail.");
            }
        }

        _buildExportSvg({ padding = 80 } = {}) {
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

            for (const n of this.nodes.values()) {
                minX = Math.min(minX, n.x);
                minY = Math.min(minY, n.y);
                maxX = Math.max(maxX, n.x + n.w);
                maxY = Math.max(maxY, n.y + n.h);
            }

            if (!Number.isFinite(minX)) return { svgText: "", width: 1, height: 1 };

            const width = Math.ceil((maxX - minX) + padding * 2);
            const height = Math.ceil((maxY - minY) + padding * 2);

            const mapX = (x) => (x - minX) + padding;
            const mapY = (y) => (y - minY) + padding;

            const esc = (s) =>
                String(s)
                    .replaceAll("&", "&amp;")
                    .replaceAll("<", "&lt;")
                    .replaceAll(">", "&gt;")
                    .replaceAll('"', "&quot;")
                    .replaceAll("'", "&#39;");

            const statusText = (status) => {
                if (status === "urgent") return "URGENT";
                if (status === "done") return "CONCLU";
                return "EN ATTENTE";
            };

            const statusColor = (status) => {
                if (status === "urgent") return "#ef4444";
                if (status === "done") return "#22c55e";
                return "#f59e0b";
            };

            const wrapLines = (text, maxChars, maxLines) => {
                const words = String(text || "").trim().split(/\s+/).filter(Boolean);
                if (!words.length) return [""];
                const lines = [];
                let cur = "";
                for (const w of words) {
                    const next = cur ? `${cur} ${w}` : w;
                    if (next.length <= maxChars) cur = next;
                    else {
                        lines.push(cur || w);
                        cur = cur ? w : "";
                    }
                    if (lines.length >= maxLines) break;
                }
                if (lines.length < maxLines && cur) lines.push(cur);
                if (lines.length > maxLines) return lines.slice(0, maxLines);
                return lines;
            };

            const edges = Array.from(this.edges.values())
                .filter((e) => this.nodes.has(e.from) && this.nodes.has(e.to))
                .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));

            const edgePaths = edges.map((e) => {
                const from = this.nodes.get(e.from);
                const to = this.nodes.get(e.to);
                const x1 = mapX(from.x + from.w / 2);
                const y1 = mapY(from.y + from.h + 10);
                const x2 = mapX(to.x + to.w / 2);
                const y2 = mapY(to.y - 10);
                const midY = (y1 + y2) / 2;
                return `<path d="M ${x1} ${y1} V ${midY} H ${x2} V ${y2}" stroke="rgba(255,255,255,.72)" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
            }).join("");

            const nodesSvg = Array.from(this.nodes.values()).map((n) => {
                const x = mapX(n.x);
                const y = mapY(n.y);
                const rx = n.kind === "child" ? 20 : 22;
                const ry = rx;

                const titleLines = wrapLines(n.text, 22, 3);
                const fontSize = 20;
                const lineH = 24;

                const label = esc(statusText(n.status));
                const pillColor = statusColor(n.status);

                const titleTspans = titleLines
                    .map((ln, i) => `<tspan x="${x + 18}" dy="${i === 0 ? 0 : lineH}">${esc(ln)}</tspan>`)
                    .join("");

                return `
          <g>
            <rect x="${x}" y="${y}" width="${n.w}" height="${n.h}" rx="${rx}" ry="${ry}" fill="rgba(255,255,255,.92)" stroke="rgba(15,23,42,.16)" />
            <rect x="${x + n.w - 92}" y="${y}" width="92" height="${n.h}" rx="${rx}" ry="${ry}" fill="rgba(255,255,255,.90)" opacity=".90"/>
            <text x="${x + 18}" y="${y + 42}" font-family="ui-sans-serif, system-ui" font-size="${fontSize}" font-weight="900" fill="rgba(15,23,42,.92)">${titleTspans}</text>
            <g>
              <rect x="${x + 18}" y="${y + n.h - 44}" width="160" height="28" rx="14" ry="14" fill="${pillColor}" opacity=".18" stroke="${pillColor}" />
              <text x="${x + 30}" y="${y + n.h - 24}" font-family="ui-sans-serif, system-ui" font-size="12" font-weight="900" letter-spacing=".8" fill="rgba(15,23,42,.75)">${label}</text>
            </g>
          </g>
        `;
            }).join("");

            const svgText = `
        <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
          <defs>
            <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
              <feDropShadow dx="0" dy="12" stdDeviation="10" flood-color="rgba(2,6,23,.18)"/>
            </filter>
          </defs>

          <rect width="100%" height="100%" fill="#0f172a"/>
          <g filter="url(#shadow)">${edgePaths}</g>
          <g filter="url(#shadow)">${nodesSvg}</g>
        </svg>
      `.trim();

            return { svgText, width, height };
        }

        _svgTextToPngDataUrl(svgText, width, height, scale) {
            return new Promise((resolve, reject) => {
                const svgBlob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
                const url = URL.createObjectURL(svgBlob);

                const img = new Image();
                img.onload = () => {
                    const canvas = document.createElement("canvas");
                    canvas.width = Math.max(1, Math.floor(width * scale));
                    canvas.height = Math.max(1, Math.floor(height * scale));

                    const ctx = canvas.getContext("2d");
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = "high";

                    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                    URL.revokeObjectURL(url);

                    resolve(canvas.toDataURL("image/png"));
                };
                img.onerror = (err) => {
                    URL.revokeObjectURL(url);
                    reject(err);
                };
                img.src = url;
            });
        }

        _downloadDataUrl(dataUrl, filename) {
            const a = document.createElement("a");
            a.href = dataUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
        }
    }

    window.whiteboardOrg = new WhiteboardOrgApp();
})();

(() => {
    const splash = document.getElementById("splash");
    if (!splash) return;

    const MIN_MS = 850;              // durée mini d’affichage
    const t0 = performance.now();
    let done = false;

    function reallyHide() {
        if (done) return;
        done = true;
        splash.classList.add("is-hiding");
        splash.addEventListener("animationend", () => splash.remove(), { once: true });
        // fallback si animationend ne part pas
        setTimeout(() => splash.remove(), 600);
    }

    // Appelable quand TON app est prête (recommandé)
    window.hideSplash = function hideSplash() {
        const elapsed = performance.now() - t0;
        setTimeout(reallyHide, Math.max(0, MIN_MS - elapsed));
    };

    // Sinon, on masque automatiquement quand tout est chargé
    window.addEventListener("load", () => window.hideSplash(), { once: true });

    // Optionnel : cliquer pour passer
    splash.addEventListener("click", () => window.hideSplash());
})();