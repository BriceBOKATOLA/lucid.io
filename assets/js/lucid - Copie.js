(() => {
    "use strict";

    const STORAGE_KEY = "whiteboard_org_v2";

    function uid(prefix) {
        return `${prefix}_${Math.random().toString(16).slice(2)}_${Date.now().toString(16)}`;
    }

    function clamp(v, min, max) {
        return Math.max(min, Math.min(max, v));
    }

    function deepClone(obj) {
        return JSON.parse(JSON.stringify(obj));
    }

    class WhiteboardOrg {

        _ensureEdgeMask() {
            // defs
            let defs = this.edgesSvgEl.querySelector("defs");
            if (!defs) {
                defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
                this.edgesSvgEl.appendChild(defs);
            }

            // mask
            this.maskEl = defs.querySelector("#nodeMask");
            if (!this.maskEl) {
                this.maskEl = document.createElementNS("http://www.w3.org/2000/svg", "mask");
                this.maskEl.setAttribute("id", "nodeMask");
                this.maskEl.setAttribute("maskUnits", "userSpaceOnUse");
                this.maskEl.setAttribute("maskContentUnits", "userSpaceOnUse");
                defs.appendChild(this.maskEl);

                this.maskBaseRectEl = document.createElementNS("http://www.w3.org/2000/svg", "rect");
                this.maskBaseRectEl.setAttribute("fill", "white");
                this.maskEl.appendChild(this.maskBaseRectEl);
            }

            // group pour les paths
            this.edgeGroupEl = this.edgesSvgEl.querySelector('g[data-edges="1"]');
            if (!this.edgeGroupEl) {
                this.edgeGroupEl = document.createElementNS("http://www.w3.org/2000/svg", "g");
                this.edgeGroupEl.setAttribute("data-edges", "1");
                this.edgeGroupEl.setAttribute("mask", "url(#nodeMask)");
                this.edgesSvgEl.appendChild(this.edgeGroupEl);
            }
        }

        _updateEdgeMask() {
            this._ensureEdgeMask();

            const r = this.canvasEl.getBoundingClientRect();
            const w = Math.max(1, Math.floor(r.width));
            const h = Math.max(1, Math.floor(r.height));

            this.maskBaseRectEl.setAttribute("x", "0");
            this.maskBaseRectEl.setAttribute("y", "0");
            this.maskBaseRectEl.setAttribute("width", String(w));
            this.maskBaseRectEl.setAttribute("height", String(h));

            const inset = 1; // 1px écran
            const rx = 14 * (this.transform.scale || 1);

            const alive = new Set();

            for (const n of this.nodes.values()) {
                alive.add(n.id);

                let rectEl = this.maskNodeRects.get(n.id);
                if (!rectEl) {
                    rectEl = document.createElementNS("http://www.w3.org/2000/svg", "rect");
                    rectEl.setAttribute("fill", "black");
                    this.maskEl.appendChild(rectEl);
                    this.maskNodeRects.set(n.id, rectEl);
                }

                const tl = this._worldToCanvasLocal(n.x, n.y);
                const ww = n.w * (this.transform.scale || 1);
                const hh = n.h * (this.transform.scale || 1);

                rectEl.setAttribute("x", String(tl.x + inset));
                rectEl.setAttribute("y", String(tl.y + inset));
                rectEl.setAttribute("width", String(Math.max(0, ww - inset * 2)));
                rectEl.setAttribute("height", String(Math.max(0, hh - inset * 2)));
                rectEl.setAttribute("rx", String(rx));
                rectEl.setAttribute("ry", String(rx));
            }

            for (const [id, el] of this.maskNodeRects) {
                if (!alive.has(id)) {
                    el.remove();
                    this.maskNodeRects.delete(id);
                }
            }
        }


        constructor() {
            this.canvasEl = document.getElementById("canvas");
            this.viewportEl = document.getElementById("viewport");
            this.nodesLayerEl = document.getElementById("nodesLayer");
            this.edgesSvgEl = document.getElementById("edgesLayer");
            this.edgeGroupEl = null;
            this.maskEl = null;
            this.maskBaseRectEl = null;
            this.maskNodeRects = new Map();

            this._ensureEdgeMask();


            this.btnSelect = document.getElementById("btnSelect");
            this.btnConnect = document.getElementById("btnConnect");
            this.btnAddNode = document.getElementById("btnAddNode");
            this.btnAddChild = document.getElementById("btnAddChild");
            this.btnLayout = document.getElementById("btnLayout");
            this.btnDelete = document.getElementById("btnDelete");
            this.btnReset = document.getElementById("btnReset");
            this.btnZoomIn = document.getElementById("btnZoomIn");
            this.btnZoomOut = document.getElementById("btnZoomOut");
            this.btnFit = document.getElementById("btnFit");

            this.mode = "select"; // select | connect
            this.connectFrom = null;

            /** @type {Map<string, {id:string,x:number,y:number,w:number,h:number,text:string}>} */
            this.nodes = new Map();
            /** @type {Map<string, {id:string,from:string,to:string,createdAt:number}>} */
            this.edges = new Map();

            this.selection = new Set();
            this.nodeEls = new Map();
            this.edgeEls = new Map();

            this.transform = { tx: 0, ty: 0, scale: 1 };

            this.drag = null; // {kind:'pan'|'node', startClient, startTransform, startPositions}
            this.spaceDown = false;

            this._bind();
            this._load();
            this._renderAll();
            this._updateToolbar();
        }

        _bind() {
            this.btnSelect.addEventListener("click", () => this.setMode("select"));
            this.btnConnect.addEventListener("click", () => this.setMode("connect"));
            this.btnAddNode.addEventListener("click", () => this.addNodeAtCenter());
            this.btnAddChild.addEventListener("click", () => this.addChild());
            this.btnLayout.addEventListener("click", () => this.autoLayout());
            this.btnDelete.addEventListener("click", () => this.deleteSelection());
            this.btnReset.addEventListener("click", () => this.reset());

            this.btnZoomIn.addEventListener("click", () => this.zoomBy(1.15, this._canvasCenterClient()));
            this.btnZoomOut.addEventListener("click", () => this.zoomBy(1 / 1.15, this._canvasCenterClient()));
            this.btnFit.addEventListener("click", () => this.fitToContent());

            this.canvasEl.addEventListener("pointerdown", (e) => this._onCanvasDown(e));
            window.addEventListener("pointermove", (e) => this._onMove(e));
            window.addEventListener("pointerup", () => this._onUp());

            this.canvasEl.addEventListener("wheel", (e) => this._onWheel(e), { passive: false });

            this.canvasEl.addEventListener("dblclick", (e) => {
                if (e.target.closest(".node")) return;
                const p = this._clientToWorld(e.clientX, e.clientY);
                this.createNode({ x: p.x, y: p.y, text: "Nouveau poste" }, true);
            });

            window.addEventListener("keydown", (e) => this._onKeyDown(e));
            window.addEventListener("keyup", (e) => {
                if (e.key === " ") this.spaceDown = false;
            });

            window.addEventListener("resize", () => this._renderAll());
        }

        setMode(mode) {
            this.mode = mode;
            this.connectFrom = null;
            this._updateToolbar();
            this._renderEdges();
        }

        _updateToolbar() {
            const isSelect = this.mode === "select";
            this.btnSelect.classList.toggle("btn-primary", isSelect);
            this.btnConnect.classList.toggle("btn-primary", !isSelect);
            this.canvasEl.style.cursor = isSelect ? "default" : "crosshair";
        }

        _onKeyDown(e) {
            if (e.key === " ") this.spaceDown = true;

            if (e.key.toLowerCase() === "v") this.setMode("select");
            if (e.key.toLowerCase() === "c") this.setMode("connect");
            if (e.key.toLowerCase() === "n") this.addNodeAtCenter();

            if (e.key === "Tab") {
                e.preventDefault();
                this.addChild();
            }

            if (e.key === "Escape") {
                if (this.mode === "connect") this.connectFrom = null;
                this.setMode("select");
            }

            if (e.key === "Delete" || e.key === "Backspace") {
                e.preventDefault();
                this.deleteSelection();
            }
        }

        _onWheel(e) {
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
            this.zoomBy(factor, { x: e.clientX, y: e.clientY });
        }

        _onCanvasDown(e) {
            const onNode = !!e.target.closest(".node");

            if (e.button === 1 || this.spaceDown) {
                e.preventDefault();
                this.drag = {
                    kind: "pan",
                    startClient: { x: e.clientX, y: e.clientY },
                    startTransform: deepClone(this.transform),
                };
                return;
            }

            if (!onNode) {
                if (this.mode === "connect") this.connectFrom = null;
                this.clearSelection();
            }
        }

        _onMove(e) {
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

        _onUp() {
            this.drag = null;
            this._save();
        }

        zoomBy(factor, clientPoint) {
            const prev = this.transform.scale;
            const next = clamp(prev * factor, 0.25, 2.6);

            const before = this._clientToWorld(clientPoint.x, clientPoint.y);
            this.transform.scale = next;
            const after = this._clientToWorld(clientPoint.x, clientPoint.y);

            this.transform.tx += (after.x - before.x) * next;
            this.transform.ty += (after.y - before.y) * next;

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

        addNodeAtCenter() {
            const c = this._canvasCenterClient();
            const p = this._clientToWorld(c.x, c.y);
            this.createNode({ x: p.x, y: p.y, text: "Poste" }, true);
        }

        createNode({ x, y, text }, select = false) {
            const id = uid("node");
            const node = { id, x, y, w: 220, h: 72, text };
            this.nodes.set(id, node);

            if (select) {
                this.clearSelection();
                this.selection.add(id);
            }

            this._renderAll();
            this._save();
            return id;
        }

        addChild() {
            if (this.selection.size !== 1) return;
            const parentId = Array.from(this.selection)[0];
            const parent = this.nodes.get(parentId);
            if (!parent) return;

            const childId = this.createNode(
                { x: parent.x, y: parent.y + parent.h + 110, text: "Enfant" },
                true
            );

            this.createEdge(parentId, childId);
            this.autoLayout();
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
            this._updateToolbar();
            this._renderAll();
        }

        clearSelection() {
            this.selection.clear();
            this._renderNodes();
            this._renderEdges();
            this._save();
        }

        createEdge(from, to) {
            if (!this.nodes.has(from) || !this.nodes.has(to)) return null;
            if (from === to) return null;

            // avoid exact duplicate (same from->to)
            for (const e of this.edges.values()) {
                if (e.from === from && e.to === to) return e.id;
            }

            const id = uid("edge");
            this.edges.set(id, { id, from, to, createdAt: Date.now() + Math.random() });
            return id;
        }

        _createNodeEl(id) {
            const el = document.createElement("div");
            el.className = "node";
            el.dataset.id = id;

            el.innerHTML = `
        <div class="title" tabindex="0"></div>
        <div class="meta">Double-clic pour éditer</div>
      `;

            el.addEventListener("pointerdown", (e) => {
                e.stopPropagation();
                const nodeId = el.dataset.id;

                if (this.mode === "connect") {
                    this._connectClick(nodeId);
                    return;
                }

                if (!this.selection.has(nodeId)) {
                    this.clearSelection();
                    this.selection.add(nodeId);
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

            el.addEventListener("dblclick", (e) => {
                e.stopPropagation();
                const nodeId = el.dataset.id;
                this.clearSelection();
                this.selection.add(nodeId);
                this._startEditing(el, nodeId);
            });

            return el;
        }

        _startEditing(nodeEl, nodeId) {
            const titleEl = nodeEl.querySelector(".title");
            if (!titleEl) return;

            titleEl.setAttribute("contenteditable", "true");
            titleEl.focus();

            const onKey = (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    titleEl.blur();
                }
                if (e.key === "Escape") {
                    e.preventDefault();
                    const n = this.nodes.get(nodeId);
                    if (n) titleEl.textContent = n.text;
                    titleEl.blur();
                }
            };

            const onBlur = () => {
                titleEl.setAttribute("contenteditable", "false");
                titleEl.removeEventListener("keydown", onKey);
                titleEl.removeEventListener("blur", onBlur);

                const n = this.nodes.get(nodeId);
                if (!n) return;

                const txt = (titleEl.textContent || "").trim() || "Poste";
                n.text = txt;
                this._renderNodes();
                this._save();
            };

            titleEl.addEventListener("keydown", onKey);
            titleEl.addEventListener("blur", onBlur);

            const range = document.createRange();
            range.selectNodeContents(titleEl);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
        }

        _connectClick(nodeId) {
            // chain connect: source stays selected to connect to multiple targets
            if (!this.connectFrom) {
                this.connectFrom = nodeId;
                this._renderNodes();
                this._renderEdges();
                return;
            }

            if (this.connectFrom === nodeId) {
                this.connectFrom = null;
                this._renderNodes();
                this._renderEdges();
                return;
            }

            const from = this.connectFrom;
            const to = nodeId;

            if (this._wouldCreateCyclePrimary(from, to)) {
                // doesn't forbid edge, only avoids making layout parent cycles;
                // user still wants multi connections -> we still allow the edge.
            }

            this.createEdge(from, to);

            // keep source (connectFrom) for rapid multi-connections
            this.clearSelection();
            this.selection.add(to);

            this._renderAll();
            this._save();
        }

        _wouldCreateCyclePrimary(from, to) {
            // conservative check using current primary-parent map
            const parents = this._primaryParentMap();
            // simulate: to's primary parent becomes from
            parents.set(to, from);

            let cur = from;
            while (cur) {
                if (cur === to) return true;
                cur = parents.get(cur) || null;
            }
            return false;
        }

        _primaryParentMap() {
            // choose earliest incoming edge as "primary parent" for layout
            const bestIncoming = new Map(); // child -> edge
            for (const e of this.edges.values()) {
                const prev = bestIncoming.get(e.to);
                if (!prev || e.createdAt < prev.createdAt) bestIncoming.set(e.to, e);
            }
            const parents = new Map();
            for (const [child, edge] of bestIncoming) {
                if (this.nodes.has(edge.from) && this.nodes.has(child)) parents.set(child, edge.from);
            }
            return parents;
        }

        autoLayout() {
            if (this.nodes.size === 0) return;

            const parents = this._primaryParentMap();

            const childrenByParent = new Map();
            for (const [child, parent] of parents) {
                if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
                childrenByParent.get(parent).push(child);
            }
            for (const [p, arr] of childrenByParent) arr.sort();

            const roots = Array.from(this.nodes.keys()).filter((id) => !parents.has(id) || !this.nodes.has(parents.get(id)));

            const gapX = 50;
            const gapY = 110;
            const widths = new Map();

            const buildTree = (id) => ({
                id,
                children: (childrenByParent.get(id) || []).map(buildTree),
            });

            const computeWidths = (t) => {
                const n = this.nodes.get(t.id);
                const selfW = n?.w ?? 220;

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
                const selfW = n?.w ?? 220;
                const selfH = n?.h ?? 72;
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

            let cursorX = 120;
            const baseY = 90;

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

                cursorX += (widths.get(rootId) || 220) + 180;
            }

            this._renderAll();
            this._save();
        }

        _applyTransform() {
            const { tx, ty, scale } = this.transform;
            this.viewportEl.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
        }

        _clientToWorld(clientX, clientY) {
            const r = this.canvasEl.getBoundingClientRect();
            return {
                x: (clientX - r.left - this.transform.tx) / this.transform.scale,
                y: (clientY - r.top - this.transform.ty) / this.transform.scale,
            };
        }

        _canvasCenterClient() {
            const r = this.canvasEl.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }

        _worldToCanvasLocal(xW, yW) {
            return {
                x: this.transform.tx + xW * this.transform.scale,
                y: this.transform.ty + yW * this.transform.scale,
            };
        }

        _renderAll() {
            this._applyTransform();
            this._renderNodes();
            this._renderEdges();
        }

        _renderNodes() {
            for (const n of this.nodes.values()) {
                let el = this.nodeEls.get(n.id);
                if (!el) {
                    el = this._createNodeEl(n.id);
                    this.nodeEls.set(n.id, el);
                    this.nodesLayerEl.appendChild(el);
                }

                el.style.transform = `translate(${n.x}px, ${n.y}px)`;
                el.style.width = `${n.w}px`;
                el.style.minHeight = `${n.h}px`;

                const isSelected = this.selection.has(n.id);
                el.classList.toggle("selected", isSelected);

                // show connect source by outline using selected style + internal toggle
                if (this.mode === "connect" && this.connectFrom === n.id) {
                    el.style.outline = "2px solid rgba(37,99,235,.65)";
                    el.style.outlineOffset = "2px";
                } else {
                    el.style.outline = "";
                    el.style.outlineOffset = "";
                }

                const titleEl = el.querySelector(".title");
                if (titleEl && titleEl.textContent !== n.text) titleEl.textContent = n.text;
            }

            for (const [id, el] of this.nodeEls) {
                if (!this.nodes.has(id)) {
                    el.remove();
                    this.nodeEls.delete(id);
                }
            }
        }

        _renderEdges() {
            const r = this.canvasEl.getBoundingClientRect();
            const w = Math.max(1, Math.floor(r.width));
            const h = Math.max(1, Math.floor(r.height));

            this.edgesSvgEl.setAttribute("width", String(w));
            this.edgesSvgEl.setAttribute("height", String(h));
            this.edgesSvgEl.setAttribute("viewBox", `0 0 ${w} ${h}`);

            this._updateEdgeMask();

            const gap = 2; // 2px écran

            for (const e of this.edges.values()) {
                const from = this.nodes.get(e.from);
                const to = this.nodes.get(e.to);
                if (!from || !to) continue;

                let path = this.edgeEls.get(e.id);
                if (!path) {
                    path = document.createElementNS("http://www.w3.org/2000/svg", "path");
                    this.edgeEls.set(e.id, path);
                    this.edgeGroupEl.appendChild(path);
                }

                const aW = { x: from.x + from.w / 2, y: from.y + from.h };
                const bW = { x: to.x + to.w / 2, y: to.y };

                const a = this._worldToCanvasLocal(aW.x, aW.y);
                const b = this._worldToCanvasLocal(bW.x, bW.y);

                const y1 = a.y + gap;
                const y2 = b.y - gap;
                const midY = (y1 + y2) / 2;

                path.setAttribute("d", `M ${a.x} ${y1} V ${midY} H ${b.x} V ${y2}`);

                const focus = this.mode === "connect" && this.connectFrom === e.from;
                path.classList.toggle("focus", focus);
            }

            for (const [id, p] of this.edgeEls) {
                if (!this.edges.has(id)) {
                    p.remove();
                    this.edgeEls.delete(id);
                }
            }
        }


        _save() {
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
            // migrate old key if exists
            const legacy = localStorage.getItem("whiteboard_org_v1");
            const raw = localStorage.getItem(STORAGE_KEY) || legacy;

            if (!raw) {
                this._applyTransform();
                return;
            }

            try {
                const s = JSON.parse(raw);

                this.nodes = new Map((s.nodes || []).map((n) => [n.id, n]));
                this.edges = new Map((s.edges || []).map((e) => [e.id, e]));
                this.selection = new Set(s.selection || []);
                this.mode = s.mode || "select";
                this.connectFrom = s.connectFrom || null;
                this.transform = s.transform || { tx: 0, ty: 0, scale: 1 };

                // migration: if nodes had parentId (old model), convert to edges
                for (const n of this.nodes.values()) {
                    if (n.parentId) {
                        this.createEdge(n.parentId, n.id);
                        delete n.parentId;
                    }
                }

                // ensure createdAt exists
                for (const e of this.edges.values()) {
                    if (typeof e.createdAt !== "number") e.createdAt = Date.now() + Math.random();
                }

                this._updateToolbar();
                this._applyTransform();
                this._save(); // normalize to v2
            } catch {
                localStorage.removeItem(STORAGE_KEY);
            }
        }
    }

    window.whiteboardOrg = new WhiteboardOrg();
})();