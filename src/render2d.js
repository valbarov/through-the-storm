// src/render2d.js — first renderer: a Canvas 2D view from behind and above the ship.
// Temporary: the three.js renderer (docs/DESIGN.md, Stack) replaces it; the interface stays:
//   new Renderer(canvas, { reducedMotion }), draw(voyage, view, now), flash()
// view: { steer, paused, sample } (display only).

'use strict';

const { HALF_WIDTH, ENDING_S } = require('./storm');

const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function mix(c1, c2, t) {
    const a = c1.match(/\w\w/g).map((h) => parseInt(h, 16));
    const b = c2.match(/\w\w/g).map((h) => parseInt(h, 16));
    return `rgb(${a.map((v, i) => Math.round(lerp(v, b[i], t))).join(',')})`;
}

class Renderer {
    constructor(canvas, { reducedMotion = false } = {}) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.reducedMotion = reducedMotion;
        this.flashAlpha = 0;
        this.rain = Array.from({ length: 260 }, () => ({ x: Math.random(), y: Math.random(), s: 0.6 + Math.random() * 0.8 }));
        this.birds = Array.from({ length: 7 }, (_, i) => ({ x: 0.2 + i * 0.09, y: 0.12 + (i % 3) * 0.04, p: Math.random() * 6 }));
    }

    resize() {
        const c = this.canvas;
        const w = c.clientWidth;
        const h = c.clientHeight;
        if (c.width !== w || c.height !== h) {
            c.width = w;
            c.height = h;
        }
    }

    flash() {
        this.flashAlpha = this.reducedMotion ? 0.25 : 0.7;
    }

    /** World (x, y up, z ahead) -> screen, or null behind the camera. */
    project(x, y, z, cam) {
        const dz = z - cam.z;
        if (dz < 1) return null;
        const f = cam.f / dz;
        return { x: cam.cx + (x - cam.x) * f, y: cam.horizon + (cam.y - y) * f, s: f };
    }

    draw(v, view, now) {
        this.resize();
        const ctx = this.ctx;
        const W = this.canvas.width;
        const H = this.canvas.height;
        const time = now / 1000;
        const ending = v.phase === 'storm' ? 0 : clamp(v.endingTime / ENDING_S, 0, 1);
        const calm = clamp(1 - v.S, 0, 1);
        const sway = this.reducedMotion ? 0.3 : 1;
        const roll = (Math.sin(time * 1.3) * 0.05 * v.waves + v.ship.vx * 0.006 + v.ship.spin * Math.sin(time * 9) * 0.3) * sway;

        const cam = { x: v.ship.x * 0.7, y: 9, z: v.ship.z - 30, f: W * 0.75, cx: W / 2, horizon: H * 0.36 + Math.sin(time * 0.9) * 10 * v.waves * sway };
        ctx.save();
        ctx.translate(W / 2, H / 2);
        ctx.rotate(roll * 0.5);
        ctx.translate(-W / 2, -H / 2);

        // Sky and sea.
        const sky = ctx.createLinearGradient(0, 0, 0, cam.horizon);
        sky.addColorStop(0, mix('141b24', '5fb4ea', calm));
        sky.addColorStop(1, mix('2b3846', 'cfe8f6', calm));
        ctx.fillStyle = sky;
        ctx.fillRect(-W, -H, W * 3, cam.horizon + H);
        if (calm > 0.6) {
            ctx.fillStyle = `rgba(255, 236, 170, ${clamp((calm - 0.6) / 0.4, 0, 1)})`;
            ctx.beginPath();
            ctx.arc(W * 0.72, cam.horizon - H * 0.12 + (1 - calm) * H * 0.3, H * 0.06, 0, Math.PI * 2);
            ctx.fill();
        }
        const sea = ctx.createLinearGradient(0, cam.horizon, 0, H);
        sea.addColorStop(0, mix('1b2c38', '3d8fc4', calm));
        sea.addColorStop(1, mix('07141d', '17577f', calm));
        ctx.fillStyle = sea;
        ctx.fillRect(-W, cam.horizon, W * 3, H * 2);

        // Wave lines on the sea, moving with the ship.
        ctx.lineWidth = 1;
        for (let k = 0; k < 40; k++) {
            const z = Math.floor(v.ship.z / 6) * 6 + k * 6 - 10;
            const a = this.project(0, 0, z, cam);
            if (!a) continue;
            const alpha = clamp(0.08 + v.waves * 0.25, 0, 0.4) * clamp(a.s / 20, 0.2, 1);
            ctx.strokeStyle = `rgba(220, 235, 245, ${alpha})`;
            ctx.beginPath();
            for (let x = -HALF_WIDTH - 40; x <= HALF_WIDTH + 40; x += 4) {
                const y = Math.sin(x * 0.25 + z * 0.4 + time * 2) * v.waves * 0.8;
                const p = this.project(x, y, z, cam);
                if (!p) continue;
                if (x === -HALF_WIDTH - 40) ctx.moveTo(p.x, p.y);
                else ctx.lineTo(p.x, p.y);
            }
            ctx.stroke();
        }

        // Hazards, far to near.
        const hz = v.hazards.slice().sort((a, b) => b.z - a.z);
        for (const h of hz) this.drawHazard(h, v, cam, time);
        // Lost cargo: yellow crates.
        for (const c of v.cargo || []) {
            if (c.taken) continue;
            const p = this.project(c.x, 0, c.z, cam);
            if (!p) continue;
            const r = 1.3 * p.s;
            ctx.fillStyle = '#f2b42c';
            ctx.fillRect(p.x - r / 2, p.y - r, r, r);
        }

        this.drawShip(v, cam, time);

        // Rain.
        if (v.S > 0.05 && !this.reducedMotion) {
            ctx.strokeStyle = `rgba(200, 215, 230, ${0.35 * v.S})`;
            ctx.lineWidth = 1.2;
            const n = Math.floor(this.rain.length * v.S);
            const slant = v.windDir * v.wind * 18;
            ctx.beginPath();
            for (let i = 0; i < n; i++) {
                const r = this.rain[i];
                const y = ((r.y + time * r.s * 1.3) % 1) * H;
                const x = ((r.x + time * 0.05 * v.windDir) % 1 + 1) % 1 * W;
                ctx.moveTo(x, y);
                ctx.lineTo(x + slant, y + 22 * r.s);
            }
            ctx.stroke();
        }

        // Birds in the calm.
        if (calm > 0.85 || ending > 0) {
            ctx.strokeStyle = 'rgba(30, 40, 50, 0.8)';
            ctx.lineWidth = 2;
            for (const b of this.birds) {
                const bx = ((b.x + time * 0.02) % 1) * W;
                const by = b.y * H + Math.sin(time + b.p) * 6;
                const flap = Math.sin(time * 6 + b.p) * 5;
                ctx.beginPath();
                ctx.moveTo(bx - 10, by - flap);
                ctx.quadraticCurveTo(bx - 4, by - 4, bx, by);
                ctx.quadraticCurveTo(bx + 4, by - 4, bx + 10, by - flap);
                ctx.stroke();
            }
        }
        ctx.restore();

        // Lightning flash.
        if (this.flashAlpha > 0.01) {
            ctx.fillStyle = `rgba(255, 255, 255, ${this.flashAlpha})`;
            ctx.fillRect(0, 0, W, H);
            this.flashAlpha *= 0.85;
        }
        // Ending: fade to bright as the ship sails off.
        if (ending > 0.7) {
            ctx.fillStyle = `rgba(250, 245, 230, ${(ending - 0.7) / 0.3 * 0.6})`;
            ctx.fillRect(0, 0, W, H);
        }
    }

    drawHazard(h, v, cam, time) {
        const ctx = this.ctx;
        const p = this.project(h.x, 0, h.z, cam);
        if (!p) return;
        if (h.type === 'rock') {
            const r = 3.5 * p.s;
            ctx.fillStyle = 'rgba(240, 248, 255, 0.55)';
            ctx.beginPath();
            ctx.ellipse(p.x, p.y, r * 1.5, r * 0.35, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#2b2f33';
            ctx.beginPath();
            ctx.moveTo(p.x - r, p.y);
            ctx.lineTo(p.x - r * 0.4, p.y - r * 1.6);
            ctx.lineTo(p.x + r * 0.3, p.y - r * 1.2);
            ctx.lineTo(p.x + r, p.y);
            ctx.closePath();
            ctx.fill();
        } else if (h.type === 'debris') {
            const r = 1.8 * p.s;
            const bob = Math.sin(time * 2 + h.id) * 0.3 * p.s;
            ctx.fillStyle = '#6b4a2b';
            ctx.save();
            ctx.translate(p.x, p.y + bob);
            ctx.rotate(Math.sin(h.id) * 0.6);
            ctx.fillRect(-r, -r * 0.25, r * 2, r * 0.5);
            ctx.restore();
        } else if (h.type === 'wave') {
            const a = this.project(h.x - h.halfWidth, 0, h.z, cam);
            const b = this.project(h.x + h.halfWidth, 0, h.z, cam);
            if (!a || !b) return;
            const height = (2 + 3 * v.waves) * p.s;
            ctx.fillStyle = 'rgba(16, 40, 58, 0.92)';
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.quadraticCurveTo(p.x, p.y - height * 1.6, b.x, b.y);
            ctx.closePath();
            ctx.fill();
            ctx.strokeStyle = 'rgba(235, 245, 250, 0.8)';
            ctx.lineWidth = Math.max(1, p.s * 0.4);
            ctx.beginPath();
            ctx.moveTo(a.x + (b.x - a.x) * 0.15, a.y - height * 0.45);
            ctx.quadraticCurveTo(p.x, p.y - height * 0.85, b.x - (b.x - a.x) * 0.15, b.y - height * 0.45);
            ctx.stroke();
        } else if (h.type === 'lightning') {
            if (!h.struck) {
                const glow = 0.3 + 0.4 * Math.abs(Math.sin(time * 10));
                ctx.fillStyle = `rgba(190, 220, 255, ${glow})`;
                ctx.beginPath();
                ctx.ellipse(p.x, p.y, h.radius * p.s, h.radius * p.s * 0.25, 0, 0, Math.PI * 2);
                ctx.fill();
            } else if (h.strikeIn > -0.25) {
                ctx.strokeStyle = 'rgba(245, 250, 255, 0.95)';
                ctx.lineWidth = 3;
                ctx.beginPath();
                let x = p.x;
                let y = -10;
                ctx.moveTo(x, y);
                while (y < p.y) {
                    y += 30;
                    x += (Math.sin(y * 13.7 + h.id) * 18);
                    ctx.lineTo(x, Math.min(y, p.y));
                }
                ctx.stroke();
            }
        }
    }

    drawShip(v, cam, time) {
        const ctx = this.ctx;
        const s = v.ship;
        const p = this.project(s.x, 0, s.z, cam);
        if (!p) return;
        const k = p.s;
        const bob = Math.sin(time * 1.7) * 0.4 * v.waves * k;
        const tilt = clamp(s.vx * 0.03, -0.35, 0.35) + Math.sin(time * 1.3) * 0.06 * v.waves;
        ctx.save();
        ctx.translate(p.x, p.y + bob);
        ctx.rotate(tilt);
        if (s.invulnerable > 0 && Math.floor(time * 10) % 2 === 0) ctx.globalAlpha = 0.6;
        // Hull (seen from behind).
        ctx.fillStyle = '#5a3b22';
        ctx.beginPath();
        ctx.moveTo(-2.2 * k, -0.6 * k);
        ctx.lineTo(2.2 * k, -0.6 * k);
        ctx.lineTo(1.4 * k, 0.9 * k);
        ctx.lineTo(-1.4 * k, 0.9 * k);
        ctx.closePath();
        ctx.fill();
        // Mast and sail.
        ctx.fillStyle = '#3a2614';
        ctx.fillRect(-0.12 * k, -6 * k, 0.24 * k, 5.5 * k);
        ctx.fillStyle = '#efe6d2';
        ctx.beginPath();
        ctx.moveTo(0, -5.8 * k);
        ctx.quadraticCurveTo((1.6 + v.wind) * k * v.windDir, -3.6 * k, 0, -1.2 * k);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
    }
}

module.exports = { Renderer };
