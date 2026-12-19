// battle.training controller v4 (Armor S3): flow-field nav, role-based objective play,
// halt-to-shoot fire discipline, friendly-fire lane checks, lead aim from tracked contacts.
const FP = 65536;
const FULL = 4096;
let rules, map, side, W, H;
let pass; // Uint8Array passable grid
let fields = []; // BFS distance fields per objective + spawn field
let spawnXY;
let prevContacts = new Map(); // id -> {x,y,tick}
let tickNow = 0;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileAt(x, y) { return map.terrain[Math.floor(y / FP) * W + Math.floor(x / FP)]; }
function passableXY(tx, ty) { return tx >= 0 && ty >= 0 && tx < W && ty < H && pass[ty * W + tx] === 1; }

function bfsField(sx, sy) {
  const f = new Int32Array(W * H).fill(-1);
  const q = [sy * W + sx]; f[sy * W + sx] = 0;
  for (let head = 0; head < q.length; head++) {
    const c = q[head], cx = c % W, cy = (c / W) | 0, d = f[c] + 1;
    if (cx > 0 && f[c - 1] < 0 && pass[c - 1]) { f[c - 1] = d; q.push(c - 1); }
    if (cx < W - 1 && f[c + 1] < 0 && pass[c + 1]) { f[c + 1] = d; q.push(c + 1); }
    if (cy > 0 && f[c - W] < 0 && pass[c - W]) { f[c - W] = d; q.push(c - W); }
    if (cy < H - 1 && f[c + W] < 0 && pass[c + W]) { f[c + W] = d; q.push(c + W); }
  }
  return f;
}
// steer downhill on a BFS field toward its source; returns order fields or null if arrived
function followField(u, field, spec) {
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  const here = field[ty * W + tx];
  if (here <= 0) return null;
  let bx = tx, by = ty, bd = here;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!passableXY(nx, ny)) continue;
    const d = field[ny * W + nx];
    if (d >= 0 && d < bd) { bd = d; bx = nx; by = ny; }
  }
  const gx = bx * FP + FP / 2, gy = by * FP + FP / 2;
  return steerToward(u, gx, gy, spec);
}
function steerToward(u, gx, gy, spec) {
  const want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  return {
    steer: Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP))),
    throttle: Math.abs(d) > 800 ? Math.round(FP * 0.2) : Math.abs(d) > 380 ? Math.round(FP * 0.6) : FP,
  };
}
// crude LOS: sample tiles along the line; blocked by ruin/building(8), stopped by 4+ forest tiles
function losClear(ax, ay, bx, by) {
  const steps = Math.max(2, Math.floor(dist(ax, ay, bx, by) / (FP * 0.9)));
  let forest = 0;
  for (let i = 1; i < steps; i++) {
    const t = tileAt(ax + (bx - ax) * i / steps, ay + (by - ay) * i / steps);
    if (t === 6 || t === 8) return false;
    if (t === 1 && ++forest >= 4) return false;
  }
  return true;
}
function laneClear(u, target, friendlies) {
  const a = angleTo(u.x, u.y, target.x, target.y);
  const td = dist(u.x, u.y, target.x, target.y);
  for (const f of friendlies) {
    if (f.id === u.id || !f.alive) continue;
    const fd = dist(u.x, u.y, f.x, f.y);
    if (fd < td - FP && Math.abs(angDiff(a, angleTo(u.x, u.y, f.x, f.y))) < 90) return false;
  }
  return true;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const picks = [
      ["mbt", "mbt", "apc"],
      ["mbt", "apc", "apc", "scout"],
      ["mbt", "mbt", "apc"],
      ["mbt", "mbt", "scout", "scout"],
      ["mbt", "artillery", "scout", "scout"],
    ];
    for (const pick of picks) {
      const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
      if (cost <= d.budget && pick.every(k => d.roster.includes(k)) && pick.length >= d.min && pick.length <= d.max) return pick;
    }
    return undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side; W = map.width; H = map.height;
    pass = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) pass[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    const sp = map.spawns[side];
    spawnXY = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    fields = (h.objectives || []).map(o => bfsField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    fields.push(bfsField(sp[0], sp[1])); // last field = spawn (retreat/resupply)
    prevContacts = new Map();
  },
  tick(o) {
    tickNow = o.tick;
    const units = [];
    const friendlies = o.units.filter(u => u.alive);
    const centreOpens = rules.centreOpensAt ?? 0;
    const objectives = o.objectives || [];

    // track contact velocities
    const vel = new Map();
    for (const c of o.contacts) {
      const p = prevContacts.get(c.id);
      if (p && tickNow > p.tick) vel.set(c.id, [(c.x - p.x) / (tickNow - p.tick), (c.y - p.y) / (tickNow - p.tick)]);
      prevContacts.set(c.id, { x: c.x, y: c.y, tick: tickNow });
    }
    // focus target: lowest hpFrac, tie-break nearest to squad centroid
    let focus = null, focusScore = Infinity;
    for (const c of o.contacts) {
      const s = (c.hpFrac ?? FP) / FP;
      if (s < focusScore) { focusScore = s; focus = c; }
    }

    // objective assignment: nearest living ground unit per objective (APC preferred for capture)
    const assign = new Map(); // unitId -> objective index
    objectives.forEach((ob, oi) => {
      if (oi === objectives.length - 1 && objectives.length > 1 && tickNow < centreOpens && ob.weight >= 3) {
        // heavy centre locked early: only send a scout to stage nearby
      }
      let bestU = null, bestD = Infinity;
      for (const u of friendlies) {
        if (u.kind === "drone") continue;
        const d = dist(u.x, u.y, ob.x, ob.y) - (u.kind === "apc" ? FP * 6 : 0);
        if (d < bestD) { bestD = d; bestU = u; }
      }
      if (bestU && !assign.has(bestU.id)) assign.set(bestU.id, oi);
    });

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const maxHp = u.maxHp || spec.hp || 100;
      const hpFrac = u.hp / maxHp;
      const gun = spec.gun || {};
      const isDirect = gun.mode === "direct";
      const isIndirect = gun.mode === "indirect" || gun.mode === "arc";
      const isLock = gun.mode === "lock" || gun.mode === "guided" || gun.mode === "missile";

      // target selection
      let target = null, td = Infinity;
      for (const c of o.contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < td) { td = d; target = c; } }
      if (focus && dist(u.x, u.y, focus.x, focus.y) <= (gun.maxRange || FP * 30) * 1.2) { target = focus; td = dist(u.x, u.y, focus.x, focus.y); }

      // dodge incoming artillery
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (inc.ticks <= 16 && dist(u.x, u.y, inc.x, inc.y) < FP * 4.5) { dodge = [u.x + (u.x - inc.x), u.y + (u.y - inc.y)]; break; }
      }

      // movement goal
      let moveOrder = null;
      const ammoOut = u.ammo === 0;
      const myObj = assign.get(u.id);
      const inRange = target && td <= (gun.maxRange || 0);
      const wantShoot = target && gun.mode && gun.mode !== "none" && inRange && td >= (gun.minRange || 0) &&
        (isDirect ? losClear(u.x, u.y, target.x, target.y) : true);

      if (dodge && o.canMove) {
        moveOrder = steerToward(u, dodge[0], dodge[1], spec);
      } else if ((ammoOut || hpFrac < 0.22) && u.kind !== "drone") {
        // retreat to spawn to resupply / survive
        if (dist(u.x, u.y, spawnXY[0], spawnXY[1]) > FP * 2.5) moveOrder = followField(u, fields[fields.length - 1], spec);
      } else if (wantShoot && u.reload <= 6) {
        moveOrder = null; // halt and shoot accurately
      } else if (target && gun.mode && gun.mode !== "none" && td > (gun.maxRange || 0)) {
        // close to range band, prefer approaching via objective field if target near it
        moveOrder = steerToward(u, target.x, target.y, spec);
        if (u.blocked) moveOrder = followField(u, fields[fields.length - 1], spec) || moveOrder;
      } else if (myObj !== undefined) {
        const ob = objectives[myObj];
        const dObj = dist(u.x, u.y, ob.x, ob.y);
        if (dObj > (ob.radius || FP * 3) * 0.7) moveOrder = followField(u, fields[myObj], spec);
        else if (target && td < FP * 8 && u.kind === "scout") moveOrder = steerToward(u, u.x * 2 - target.x, u.y * 2 - target.y, spec);
      } else if (target) {
        moveOrder = steerToward(u, target.x, target.y, spec);
      } else {
        // no contact, no assignment: push to nearest objective not held by us
        let bi = -1, bd = Infinity;
        objectives.forEach((ob, oi) => { if (ob.owner !== side) { const d = dist(u.x, u.y, ob.x, ob.y); if (d < bd) { bd = d; bi = oi; } } });
        if (bi >= 0) moveOrder = followField(u, fields[bi], spec);
      }
      // separation: don't ram friendlies
      if (moveOrder && o.canMove) {
        for (const f of friendlies) {
          if (f.id === u.id) continue;
          const fd = dist(u.x, u.y, f.x, f.y);
          if (fd < FP * 2.2) {
            const away = angleTo(f.x, f.y, u.x, u.y);
            const cur = angleTo(u.x, u.y, u.x + Math.cos((u.heading / FULL) * 2 * Math.PI), u.y + Math.sin((u.heading / FULL) * 2 * Math.PI));
            if (Math.abs(angDiff(cur, away)) > 600) moveOrder.throttle = Math.min(moveOrder.throttle, Math.round(FP * 0.3));
          }
        }
        order.steer = moveOrder.steer; order.throttle = moveOrder.throttle;
        if (u.blocked) { order.throttle = -Math.round(FP * 0.5); order.steer = FP; }
      }

      // weapons
      if (target && gun.mode && gun.mode !== "none") {
        const v = vel.get(target.id) || [0, 0];
        const shellSpeed = gun.shellSpeed || FP * 2;
        const flight = isDirect ? td / shellSpeed : 0;
        const tx = Math.round(target.x + v[0] * flight), ty = Math.round(target.y + v[1] * flight);
        if (isLock) {
          order.target = target.id;
          if (u.lockTarget === target.id && u.reload === 0 && td >= (gun.minRange || 0) && td <= gun.maxRange && u.ammo !== 0) order.fire = true;
        } else if (isDirect) {
          order.aimAt = [tx, ty];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, tx, ty))) <= (gun.aimTolerance || 100);
          const halted = Math.abs(u.speed || 0) < FP * 0.02;
          if (u.reload === 0 && aimed && td <= gun.maxRange && u.ammo !== 0 &&
              losClear(u.x, u.y, target.x, target.y) && laneClear(u, target, friendlies) &&
              (halted || td < gun.maxRange * 0.55)) order.fire = true;
          // secondary MG vs drones / close targets
          if (spec.secondary && u.reload2 === 0 && td <= spec.secondary.maxRange && target.kind === "drone") order.fire = true;
        } else if (isIndirect) {
          if (u.reload === 0 && td >= (gun.minRange || 0) && td <= gun.maxRange && u.ammo !== 0) {
            // lead by shell flight time: 2s + 0.05s/tile -> ticks
            const ft = 40 + Math.round(td / FP);
            order.fire = [Math.round(target.x + v[0] * ft), Math.round(target.y + v[1] * ft)];
          }
        }
      }
      units.push(order);
    }
    return { units };
  },
};
