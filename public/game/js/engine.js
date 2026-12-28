(function (global) {
  'use strict';

  const LD = (global.LevelDevil = global.LevelDevil || {});

  // Exact Level Devil Tiled dimensions & official Defold physics constants
  const TILE = 16;
  const WIDTH = 528;  // 33 * 16
  const HEIGHT = 336; // 21 * 16
  // Tiled's placement rectangle supplies the pivot, not an additional scale.
  // Most actors use one logical tile. Large spherical sprites and enemies
  // have different native extents (independent of the authored hitbox).
  const SPRITE_SIZE = {
    ball: [32, 32], ball_128: [128, 128], blackhole: [50, 50], enemy: [14, 15],
    boss_eyes: [240, 60], boss_eyes_laugh: [240, 60],
  };

  const PHYSICS = {
    acceleration: 6666,
    deceleration: 600, // Exact official default_values.HERO.deceleration
    max_fall: 200,
    max_speed: 81.36,
    jump_height: 180,
    gravity_intensity: 790,
    jetpack_power: 444,
    jetpack_max_speed: 100,
    coyote_duration: 0.055, // Exact official CONSTANTS.COYOTE_DURATION
    jump_buffer_duration: 0.085,
    footstep_duration: 0.22, // Exact official CONSTANTS.FOOT_STEP_DURATION
    spawn_duration: 0.3,
    trigger_wakeup: 0.28,
    spring_jump_height: 315,
    collider_w: 6.5,
    collider_h: 12.8,
  };

  function aabb(a, b) {
    return (
      a.x < b.x + b.w &&
      a.x + a.w > b.x &&
      a.y < b.y + b.h &&
      a.y + a.h > b.y
    );
  }

  // Return the contact limits along the actor's movement axes. A sloped
  // platform must not block the empty corners of its bounding box.
  function contact(actor, b) {
    if (!aabb(actor, b)) return null;
    if (!b.axes && !b.radius) return b;
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const hx = actor.w / 2, hy = actor.h / 2;
    const dx = actor.x + hx - cx, dy = actor.y + hy - cy;
    let left = -b.w / 2, right = -left, top = -b.h / 2, bottom = -top;
    if (b.radius) {
      const x = Math.max(0, Math.abs(dx) - hx), y = Math.max(0, Math.abs(dy) - hy);
      const rr = b.radius ** 2;
      if (x*x + y*y >= rr - 1e-8) return null;
      right = Math.sqrt(rr - y*y);
      bottom = Math.sqrt(rr - x*x);
      left = -right;
      top = -bottom;
    } else {
      // The world X/Y axes were checked by aabb. Clip by each local axis
      // after expanding its projection by the player's half-extents.
      for (const [nx, ny, half] of b.axes) {
        const reach = half + hx * Math.abs(nx) + hy * Math.abs(ny);
        if (Math.abs(nx * dx + ny * dy) >= reach - 1e-8) return null;
        left = Math.max(left, -dy * ny / nx - reach / Math.abs(nx) + hx);
        right = Math.min(right, -dy * ny / nx + reach / Math.abs(nx) - hx);
        top = Math.max(top, -dx * nx / ny - reach / Math.abs(ny) + hy);
        bottom = Math.min(bottom, -dx * nx / ny + reach / Math.abs(ny) - hy);
      }
    }
    return { x: cx + left, y: cy + top, w: right - left, h: bottom - top };
  }

  function makeInput() {
    return {
      down: false,
      left: false,
      right: false,
      jump: false,
      jumpPressed: false,
      jumpReleased: false,
    };
  }

  function parseList(str) {
    if (str === undefined || str === null || str === '') return [];
    return String(str)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  function parseNumbers(str) {
    return parseList(str).map(Number).filter((n) => !Number.isNaN(n));
  }

  function parseClamp(value) {
    const bounds = value && typeof value === 'object' ? [value.x, value.y] : parseNumbers(value);
    return bounds.length === 2 && bounds.every(Number.isFinite) ? bounds : null;
  }

  function groupById(items, key) {
    const groups = new Map();
    for (const item of items) {
      const id = item[key];
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(item);
    }
    return groups;
  }

  function tiledCenter(obj, mapHeightPx) {
    const w = obj.w || 16;
    const h = obj.h || 16;
    const rotRad = -((obj.rot || 0) * Math.PI) / 180;
    let px = obj.x + w * 0.5;
    let py = mapHeightPx - obj.y + h * 0.5;
    if (obj.rot) {
      const pivX = w * 0.5;
      const pivY = h * 0.5;
      const c = Math.cos(rotRad);
      const s = Math.sin(rotRad);
      px += pivX * c - pivY * s - pivX;
      py += pivX * s + pivY * c - pivY;
    }
    return { cx: px, cy: mapHeightPx - py };
  }

  // Tiny avatars traverse pixel-width channels. Quantize only their
  // collision footprint, not the visual scale or normal-size physics.
  function scaledCollider(size, scale) {
    return scale > 0 && scale <= 0.25 ? Math.max(1, Math.round(size * scale)) : size * scale;
  }

  class GameEngine {
    constructor(callbacks = {}) {
      this.callbacks = callbacks;
      this.savedKeys = new Set(callbacks.keys || []);
      this.levelDef = null;
      this.levelIndex = 0;
      this.twoPlayer = false; // true = Chapter 0 Versus Race Mode!
      this.onlineLocalSlot = null; // 0 | 1 in online versus; null in local/1P
      this.rngSeed = null;
      this.rngState = 0;

      this.players = [];
      this.player = null;
      this.groundRects = [];
      this.objects = [];
      this.triggers = [];
      this.delayedActions = [];
      this.rhythmTimers = [];
      this.particles = [];
      this.spawnParticlesList = [];

      this.levelJumpTriggers = [];
      this.jumpTriggerCooldown = 0.8;
      this.jumpTriggerTimer = 0;

      this.mapWidth = WIDTH;
      this.mapHeight = HEIGHT;
      this.camX = 0;
      this.camY = 0;
      this.camFollowTarget = null;
      this.camAutoScrollX = 0;
      this.camAutoScrollY = 0;
      this.coinsCollected = 0;
      this.coinsTriggerAmount = 0;
      this.coinsTriggersToActivate = [];
      this.keysCollected = 0;
      this.labels = [];

      // Versus countdown (3 -> 2 -> 1 -> GO! at 0.55s per step from countdown.gui_script)
      this.countdownActive = false;
      this.countdownStep = 0; // 0='3', 1='2', 2='1', 3='GO!'
      this.countdownTimer = 0;

      this.shakeTime = 0;
      this.shakeIntensity = 0;
      this.elapsed = 0;
      this.levelDeaths = 0;
      this.paused = false;
      this.roundEnded = false;
      this.deathTimer = 0;
      this.awaitingRetry = false;
      this.winTimer = 0;
      this.winDoor = null;
      this.winPlayerIdx = 0;
      this.doorClosePlayed = false;

      this.inputs = [makeInput(), makeInput()];
    }

    setTwoPlayer(enabled) {
      this.twoPlayer = !!enabled;
    }

    setOnlineConfig(cfg = {}) {
      this.onlineLocalSlot = cfg.localSlot === 0 || cfg.localSlot === 1 ? cfg.localSlot : null;
      if (typeof cfg.seed === 'number' && Number.isFinite(cfg.seed)) {
        this.rngSeed = cfg.seed >>> 0;
        this.rngState = this.rngSeed;
      } else {
        this.rngSeed = null;
        this.rngState = 0;
      }
    }

    clearOnlineConfig() {
      this.onlineLocalSlot = null;
      this.rngSeed = null;
      this.rngState = 0;
    }

    nextRandom() {
      if (this.rngSeed === null) return Math.random();
      // Mulberry32 deterministic PRNG shared across online peers for synced trap selection.
      let t = (this.rngState = (this.rngState + 0x6d2b79f5) >>> 0);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    loadLevel(levelDef, levelIndex, resetDeathCount = false) {
      this.levelDef = levelDef;
      this.levelIndex = levelIndex;
      if (resetDeathCount) {
        this.levelDeaths = 0;
      }
      this.resetRun();
    }

    applyHeroProps(p, cfg = {}) {
      // Exact official player2.script set_properties() + default_values.HERO merge:
      // Any field omitted in a Tiled HERO effect resets to official defaults!
      const prevGrav = p.gravityIntensity;
      const newGrav = cfg.gravity_intensity !== undefined ? cfg.gravity_intensity : PHYSICS.gravity_intensity;
      if (prevGrav !== undefined && ((prevGrav < 0 && newGrav > 0) || (prevGrav > 0 && newGrav < 0))) {
        p.vy = 0;
      }
      const gName = cfg.gravity_direction !== undefined ? cfg.gravity_direction : cfg.gravity_directions;
      p.gravityDir = gName === 'north' ? -1 : 1;
      p.lockSpriteRotation = !!cfg.gravity_direction_lock_sprite_rotation;
      p.gravityIntensity = newGrav;
      p.acceleration = cfg.acceleration !== undefined ? cfg.acceleration : PHYSICS.acceleration;
      p.deceleration =
        cfg.deceleration !== undefined
          ? cfg.deceleration
          : cfg.decelleration !== undefined
          ? cfg.decelleration
          : PHYSICS.deceleration;
      p.maxFall = cfg.max_fall !== undefined ? cfg.max_fall : PHYSICS.max_fall;
      p.maxSpeed = cfg.max_speed !== undefined ? cfg.max_speed : PHYSICS.max_speed;
      p.maxSpeedLeft = cfg.max_speed_left !== undefined ? cfg.max_speed_left : 0;
      p.maxSpeedRight = cfg.max_speed_right !== undefined ? cfg.max_speed_right : 0;
      p.jumpHeight = cfg.jump_height !== undefined ? cfg.jump_height : PHYSICS.jump_height;
      p.airborneSlowMultiplier = cfg.airborne_slow_multiplier !== undefined ? cfg.airborne_slow_multiplier : 1;
      p.reverseControls = !!cfg.reversed_controls;
      p.disabledInputs = parseList(cfg.disabled_inputs);
      p.boomMovement = parseList(cfg.boom_movement);
      p.autoJumpInterval = cfg.auto_jump_interval || 0;
      p.autoJumpTimer = p.autoJumpInterval;
      p.autoRun = ['left', 'right'].includes(cfg.auto_run) ? cfg.auto_run : false;
      p.airjumps = cfg.airjumps ? (typeof cfg.airjumps === 'number' ? cfg.airjumps : 999) : 0;
      p.airjumpsLeft = p.airjumps;
      p.jetpack = !!cfg.jetpack;
      p.jetpackPower = cfg.jetpack_power !== undefined ? cfg.jetpack_power : PHYSICS.jetpack_power;
      p.jetpackMaxSpeed = cfg.jetpack_max_speed !== undefined ? cfg.jetpack_max_speed : PHYSICS.jetpack_max_speed;
      p.soko = !!cfg.soko;
      p.wraparound = !!cfg.wraparound;
      p.flipGravityOnJump = !!cfg.flip_gravity_on_jump;
      p.gravityToFlipTo = cfg.gravity_to_flip_to || 'north';
      p.fade = null;
      p.alpha = cfg.sprite_alpha !== undefined ? cfg.sprite_alpha : 1;
      p.forceRunAnim = !!cfg.force_run_animation;
    }

    createPlayer(idx, x, y, heroCfg) {
      const cx = x + 8;
      const bottomY = y;
      // Exact official colors from player2.lua line 162:
      // 1P = #000000; 2P Versus P1 = rgb(149,62,60) #953e3c, P2 = rgb(86,58,43) #563a2b
      const color = this.twoPlayer ? (idx === 0 ? '#953e3c' : '#563a2b') : '#000000';
      const p = {
        id: idx,
        snapTarget: heroCfg.snap_to_target ?? null,
        controller: null,
        disguise: null,
        initX: cx - PHYSICS.collider_w * 0.5,
        initY: bottomY - PHYSICS.collider_h,
        x: cx - PHYSICS.collider_w * 0.5,
        y: bottomY - PHYSICS.collider_h,
        w: PHYSICS.collider_w,
        h: PHYSICS.collider_h,
        scaleX: 1,
        scaleY: 1,
        scaleAnim: null,
        warpAnim: null,
        vx: 0,
        vy: 0,
        facing: idx === 1 && cx > WIDTH / 2 ? -1 : 1,
        grounded: false,
        wasGrounded: false,
        jumpActive: false,
        coyoteTimer: 0,
        jumpBufferTimer: 0,
        animTime: 0,
        footstepTimer: 0,
        spawnTimer: PHYSICS.spawn_duration,
        respawnDelay: 0, // Used in Versus mode (0.25s pause before individual respawn)
        enabled: false,
        dead: false,
        won: false,
        alpha: 1,
        hasKey: false,
        sokoCooldown: 0,
        warpCooldown: 0,
        prevX: cx - PHYSICS.collider_w * 0.5,
        prevY: bottomY - PHYSICS.collider_h,
        color,
      };
      this.applyHeroProps(p, heroCfg || {});
      return p;
    }

    spawnConvergeParticles(p) {
      const cx = p.initX + p.w * 0.5;
      const cy = p.initY + p.h * 0.5;
      for (let i = 0; i < 8; i++) {
        const ang = (i * Math.PI * 2) / 8;
        this.spawnParticlesList.push({
          startX: cx + Math.cos(ang) * 24,
          startY: cy + Math.sin(ang) * 24,
          targetX: cx,
          targetY: cy,
          elapsed: 0,
          duration: PHYSICS.spawn_duration,
          color: p.color,
        });
      }
    }

    resetRun() {
      const def = this.levelDef;
      if (!def) return;

      if (this.rngSeed !== null) {
        this.rngState = this.rngSeed >>> 0;
      }
      this.elapsed = 0;
      this.delayedActions = [];
      this.rhythmTimers = [];
      this.particles = [];
      this.spawnParticlesList = [];
      this.shakeTime = 0;
      this.shakeIntensity = 0;
      this.roundEnded = false;
      this.deathTimer = 0;
      this.awaitingRetry = false;
      this.winTimer = 0;
      this.winDoor = null;
      this.winPlayerIdx = 0;
      this.doorClosePlayed = false;

      // In Versus mode, start 3-2-1-GO countdown (0.55s per step)
      this.isPodium = this.twoPlayer && def.objects.some(o => o.props?.OBJECT?.sprite === '2p-trophy');
      if (this.twoPlayer && !this.isPodium) {
        this.countdownActive = true;
        this.countdownStep = 0;
        this.countdownTimer = 0.55;
      } else {
        this.countdownActive = false;
        this.countdownStep = 0;
        this.countdownTimer = 0;
      }

      const gw = def.width || 33;
      const gh = def.height || 21;
      const lp = def.levelProps || {};
      this.mapWidth = gw * TILE;
      this.mapHeight = gh * TILE;
      this.camX = 0;
      this.camY = 0;
      this.camFollowTarget = null;
      this.camAutoScrollX = 0;
      this.camAutoScrollY = 0;
      this.coinsCollected = 0;
      this.coinsTriggerAmount = lp.coins_trigger_amount || 0;
      this.coinsTriggersToActivate = parseNumbers(lp.coins_triggers_to_activate);
      this.keysCollected = this.twoPlayer ? 0 : [...this.savedKeys].filter(key => key.startsWith(def.chapter + '-')).length;
      this.labels = [];
      this.solidBuffer = [];

      const mapH = this.mapHeight;
      this.levelJumpTriggers = parseNumbers(lp.triggers_to_activate_on_jump);
      this.jumpTriggerCooldown = lp.jump_check_cooldown !== undefined ? lp.jump_check_cooldown : 0.8;
      this.jumpTriggerTimer = 0;

      // Ground tilelayer rects
      this.groundRects = [];
      const gdata = def.ground || [];
      for (let r = 0; r < gh; r++) {
        let c = 0;
        while (c < gw) {
          if (gdata[r * gw + c] > 0) {
            const start = c;
            while (c < gw && gdata[r * gw + c] > 0) c++;
            this.groundRects.push({
              x: start * TILE,
              y: r * TILE,
              w: (c - start) * TILE,
              h: TILE,
            });
          } else {
            c++;
          }
        }
      }

      // Collect ALL hero spawn objects (Versus maps have 2 distinct hero objects!)
      const heroObjs = (def.objects || []).filter((o) => o.name === 'hero');
      const h0 = heroObjs[0] || { x: 112, y: 160, props: {} };
      const h1 = heroObjs[1] || { x: h0.x - 12, y: h0.y, props: h0.props || {} };

      this.players = [this.createPlayer(0, h0.x, h0.y, (h0.props && h0.props.HERO) || {})];
      if (this.twoPlayer) {
        this.players.push(this.createPlayer(1, h1.x, h1.y, (h1.props && h1.props.HERO) || {}));
      }
      if (!this.twoPlayer) {
        for (const h of heroObjs.slice(1)) {
          this.players.push(this.createPlayer(this.players.length, h.x, h.y, h.props?.HERO || {}));
        }
      }
      this.player = this.players[0];
      if (LD.sfx && LD.sfx.levelLoad) LD.sfx.levelLoad();

      for (const p of this.players) {
        this.spawnConvergeParticles(p);
      }

      // Parse all Tiled objects
      this.objects = [];
      for (const o of def.objects || []) {
        if (o.name === 'hero') continue;
        const objProp = (o.props && o.props.OBJECT) || {};
        const xScale = objProp.x_starting_scale !== undefined ? objProp.x_starting_scale : 1;
        const yScale = objProp.y_starting_scale !== undefined ? objProp.y_starting_scale : 1;
        const sprite = objProp.sprite || 'none';
        const [baseW, baseH] = SPRITE_SIZE[sprite] || [TILE, TILE];
        const w = baseW * xScale;
        const h = baseH * yScale;
        const { cx, cy } = tiledCenter(o, mapH);
        const x = cx - w * 0.5;
        const y = cy - h * 0.5;

        const cw = (objProp.collider_width !== undefined ? objProp.collider_width : 16) * xScale;
        const ch = (objProp.collider_height !== undefined ? objProp.collider_height : 16) * yScale;
        const baseCw = objProp.collider_width !== undefined ? objProp.collider_width : 16;
        const baseCh = objProp.collider_height !== undefined ? objProp.collider_height : 16;
        const baseRadius = objProp.collider_radius || 0;
        const visible = sprite === 'none' ? false : objProp.is_visible !== undefined ? objProp.is_visible : true;
        let tintColor = null;
        let tintAlpha = 1;
        if (typeof objProp.tint === 'string' && objProp.tint[0] === '#') {
          if (objProp.tint.length === 9) {
            tintAlpha = parseInt(objProp.tint.slice(1, 3), 16) / 255;
            tintColor = '#' + objProp.tint.slice(3);
          } else if (objProp.tint.length === 7) {
            tintColor = objProp.tint;
          }
        }

        this.objects.push({
          tiledId: o.id || 0,
          isWarpPoint: !!(o.props && o.props.WARP_POINT),
          name: o.name,
          trapIndex: objProp._TRAP_INDEX !== undefined ? objProp._TRAP_INDEX : -1,
          sprite,
          tint: tintColor,
          alpha: tintAlpha,
          collisionEffect: objProp.collision_effect ||
            (sprite === 'ground' && o.effects?.some(f => f.value?.is_carry_platform) ? 'ground' : 'none'),
          colliderAlignment: objProp.collider_alignment || 'none',
          colliderRadius: baseRadius * Math.max(xScale, yScale),
          baseRadius,
          x,
          y,
          w,
          h,
          baseW,
          baseH,
          scaleX: xScale,
          scaleY: yScale,
          cw,
          ch,
          baseCw,
          baseCh,
          rot: o.rot || 0,
          flip: objProp.flip || 'none',
          rotateSprite: objProp.rotate_sprite || 0,
          visualAngle: 0,
          zPos: objProp.z_position ?? objProp.z_pos ?? 0,
          prevX: x,
          prevY: y,
          visible,
          enabled: objProp.is_enabled !== undefined ? objProp.is_enabled : true,
          isCarryPlatform: false,
          effects: o.effects || [],
          specials: o.specials || [],
          effectIndex: 1,
          classIndex: 0,
          warpCooldown: 0,
          warpDone: false,
          activeAnim: null,
          scaleAnim: null,
          moveWrap: null,
          autoMove: null,
          springAnimTimer: 0,
          buttonPressed: false,
          buttonCooldownTimer: 0,
          collected: false,
        });
      }

      // Parse all Tiled triggers
      this.triggers = (def.triggers || []).map((t) => {
        const tp = t.prop || {};
        const { cx, cy } = tiledCenter(t, mapH);
        const normRot = (((t.rot || 0) % 360) + 360) % 360;
        const swapped = normRot === 90 || normRot === 270;
        const tw = swapped ? t.h || 16 : t.w || 16;
        const th = swapped ? t.w || 16 : t.h || 16;
        const rotated = normRot % 90 ? this.getObjectCollider({
          x: cx - tw / 2, y: cy - th / 2, w: tw, h: th, cw: tw, ch: th, rot: normRot,
        }) : null;
        return {
          name: t.name,
          rotated,
          activators: parseList(tp.allowed_activators || 'hero'),
          triggerIndex: tp._TRIGGER_INDEX !== undefined ? tp._TRIGGER_INDEX : -1,
          x: cx - tw * 0.5,
          y: cy - th * 0.5,
          w: tw,
          h: th,
          enabled: tp.is_enabled !== undefined ? tp.is_enabled : true,
          wakeupTimer: PHYSICS.trigger_wakeup,
          trapsToActivate: parseNumbers(tp.traps_to_activate),
          delayPerTrap: parseNumbers(tp.delay_per_trap),
          setEffectPerTrap: parseNumbers(tp.set_effect_index_per_trap),
          triggersToEnable: parseNumbers(tp.triggers_to_enable),
          triggersToDisable: parseNumbers(tp.triggers_to_disable),
          delayTriggerEnable: parseNumbers(tp.delay_per_trigger_enable),
          delayTriggerDisable: parseNumbers(tp.delay_per_trigger_disable),
          objectsToEnable: parseNumbers(tp.objects_to_enable),
          objectsToDisable: parseNumbers(tp.objects_to_disable),
          delayTrapEnable: parseNumbers(tp.delay_per_trap_enable),
          delayTrapDisable: parseNumbers(tp.delay_per_trap_disable),
          objectsToShow: parseNumbers(tp.objects_to_show),
          objectsToHide: parseNumbers(tp.objects_to_hide),
          sfxActivation: tp.sfx_activation || tp['~sfx_activation'] || 'none',
        };
      });
      this.trapsById = groupById(this.objects, 'trapIndex');
      this.triggersById = groupById(this.triggers, 'triggerIndex');
      // For alternating input switches the level may specify its own
      // re-arm delays instead of a single global input cooldown.
      if (lp.jump_check_cooldown === undefined && this.levelJumpTriggers.length) {
        const waits = this.triggers.filter(t => this.levelJumpTriggers.includes(t.triggerIndex))
          .flatMap(t => t.triggersToEnable.map((id,i) =>
            this.levelJumpTriggers.includes(id) ? t.delayTriggerEnable[i] : 0))
          .filter(delay => delay > 0);
        if (waits.length) this.jumpTriggerCooldown = Math.min(...waits);
      }
      this.oneWays = [];
      this.pushables = [];
      this.objectsById = new Map(this.objects.map(o => [o.tiledId, o]));
      this.enemyCandidates = this.objects.filter(o => o.sprite === 'enemy' || o.effects.some(f => f.type === 'ENEMY'));
      this.buttons = this.objects.filter(o => o.collisionEffect === 'button');
      this.followers = this.objects.filter(o => o.effects.some(f => f.type === 'OBJ-EFFECT_FOLLOW-OBJECT'));
      this.enemyTriggers = this.triggers.filter(t => t.activators.includes('enemy'));
      this.heroTriggers = this.triggers.filter(t => t.activators.includes('hero'));
      // A direction switch may be flush with a wall. Solid resolution stops
      // the actor exactly at its edge, before strict overlap is possible.
      for (const t of this.heroTriggers) {
        t.runSwitch = t.trapsToActivate.some((id, i) =>
          this.trapsById.get(id)?.some(o =>
            !!o.effects[(t.setEffectPerTrap[i] || 1) - 1]?.value?.auto_run));
      }

      for (const o of this.objects) {
        if (o.collisionEffect === 'onewayplatform') this.oneWays.push(o);
        if (o.collisionEffect === 'pushable' || o.effects.some(f => f.type === 'OBJ-EFFECT_PUSHABLE-BLOCK')) this.pushables.push(o);
        if (o.collisionEffect === 'key' && this.savedKeys.has(def.fid)) {
          o.visible = false;
          o.collected = true;
        }
        // Invisible motion proxies can overlap the hero before the start trigger fires.
        o.drivesHero = o.effects.some(f => f.type === 'OBJ-EFFECT_SNAP-HERO') &&
          o.effects.some(f => f.type === 'OBJ-EFFECT_ZERO_GRAV_MOVE' ||
            (f.type === 'OBJ-EFFECT_BALL' && parseList(f.value.collision_groups_to_ignore).includes('player')));
      }
    }

    findObjectByRef(refId) {
      return this.objectsById.get(refId) || this.trapsById.get(refId)?.[0] || null;
    }

    applyObjectScale(o, sx, sy) {
      const cx = o.x + o.w * 0.5;
      const cy = o.y + o.h * 0.5;
      const minS = 0.001;
      const nsx = Math.max(minS, sx);
      const nsy = Math.max(minS, sy);
      o.scaleX = nsx;
      o.scaleY = nsy;
      o.w = o.baseW * nsx;
      o.h = o.baseH * nsy;
      o.x = cx - o.w * 0.5;
      o.y = cy - o.h * 0.5;
      o.cw = (o.baseCw !== undefined ? o.baseCw : 16) * nsx;
      o.ch = (o.baseCh !== undefined ? o.baseCh : 16) * nsy;
      o.colliderRadius = (o.baseRadius || 0) * Math.max(nsx, nsy);
      if (nsx <= minS || nsy <= minS) {
        o.enabled = false;
        o.visible = false;
      } else {
        o.enabled = true;
        if (o.sprite !== 'none') o.visible = true;
      }
    }

    evaluateCompare(o, cmp) {
      const target = this.findObjectByRef(cmp.targetId);
      if (!target) return;
      const axisX = cmp.axisX;
      let a, b;
      if (cmp.basedOn === 'scale') {
        a = axisX ? o.scaleX : o.scaleY;
        b = axisX ? target.scaleX : target.scaleY;
      } else {
        const myCx = o.x + o.w * 0.5;
        const myCy = this.mapHeight - (o.y + o.h * 0.5);
        const tCx = target.x + target.w * 0.5;
        const tCy = this.mapHeight - (target.y + target.h * 0.5);
        a = axisX ? myCx : myCy;
        b = axisX ? tCx : tCy;
      }
      let ok = false;
      if (cmp.op === 'equals') ok = Math.abs(a - b) < 0.5;
      else if (cmp.op === 'not_equals') ok = Math.abs(a - b) >= 0.5;
      else if (cmp.op === 'greater_or_equals') ok = a >= b;
      else if (cmp.op === 'greater') ok = a > b;
      else if (cmp.op === 'smaller_or_equals') ok = a <= b;
      else if (cmp.op === 'smaller') ok = a < b;

      const list = ok ? cmp.trueTrigs : cmp.falseTrigs;
      for (const tid of list) {
        this.fireTriggerById(tid, null, true);
      }
    }

    getObjectCollider(o) {
      const cx = o.x + o.w * 0.5;
      const cy = o.y + o.h * 0.5;
      const r = o.colliderRadius;
      if (r > 0) return { x: cx - r, y: cy - r, w: 2*r, h: 2*r, radius: r };
      const normRot = (((o.rot || 0) % 360) + 360) % 360;

      let ldx = 0;
      let ldy = 0;
      if (o.colliderAlignment === 'south') ldy = (o.h - o.ch) * 0.5;
      else if (o.colliderAlignment === 'north') ldy = -(o.h - o.ch) * 0.5;
      else if (o.colliderAlignment === 'east') ldx = (o.w - o.cw) * 0.5;
      else if (o.colliderAlignment === 'west') ldx = -(o.w - o.cw) * 0.5;

      const rad = (normRot * Math.PI) / 180;
      const c = Math.abs(Math.cos(rad)) < 1e-8 ? 0 : Math.cos(rad);
      const s = Math.abs(Math.sin(rad)) < 1e-8 ? 0 : Math.sin(rad);
      const rdx = ldx * c - ldy * s;
      const rdy = ldx * s + ldy * c;
      const boxW = Math.abs(c) * o.cw + Math.abs(s) * o.ch;
      const boxH = Math.abs(s) * o.cw + Math.abs(c) * o.ch;

      return {
        x: cx + rdx - boxW * 0.5,
        y: cy + rdy - boxH * 0.5,
        w: boxW,
        h: boxH,
        axes: c && s ? [[c, s, o.cw / 2], [-s, c, o.ch / 2]] : null,
      };
    }

    hitsObject(actor, o) {
      return !!contact(actor, this.getObjectCollider(o));
    }

    setInputState(key, value, playerIdx = 0) {
      const inp = this.inputs[playerIdx];
      if (!inp) return;
      if (key === 'jump') {
        if (value && !inp.jump) inp.jumpPressed = true;
        if (!value && inp.jump) inp.jumpReleased = true;
      }
      inp[key] = value;
    }

    clearAllInputs() {
      for (const inp of this.inputs) {
        inp.down = false;
        inp.left = false;
        inp.right = false;
        inp.jump = false;
        inp.jumpPressed = false;
        inp.jumpReleased = false;
      }
    }

    clearEdgeInputs() {
      for (const inp of this.inputs) {
        inp.jumpPressed = false;
        inp.jumpReleased = false;
      }
    }

    addShake(intensity = 2, duration = 0.25) {
      this.shakeIntensity = Math.max(this.shakeIntensity, intensity);
      this.shakeTime = Math.max(this.shakeTime, duration);
    }

    spawnParticles(x, y, count, color, speed = 135, bounce = false) {
      for (let i = 0; i < count; i++) {
        const angle = Math.random() * Math.PI * 2;
        const mag = speed * (0.35 + Math.random() * 0.85);
        this.particles.push({
          x,
          y,
          vx: Math.cos(angle) * mag,
          vy: Math.sin(angle) * mag - (bounce ? 75 : 45),
          size: bounce ? 3 + Math.floor(Math.random() * 2) : 2 + Math.floor(Math.random() * 2),
          life: bounce ? 0.9 + Math.random() * 0.45 : 0.28 + Math.random() * 0.25,
          bounce,
          color,
        });
      }
    }

    fireTriggerById(trigId, activatorPlayer, respectActiveState = false) {
      (this.triggersById.get(trigId) || [])
        .forEach((t) => this.fireTrigger(t, respectActiveState, activatorPlayer));
    }

    fireTrigger(tr, respectActiveState = true, activatorPlayer = null) {
      if (respectActiveState && !tr.enabled) return;
      tr.enabled = false;

      if (tr.sfxActivation && tr.sfxActivation !== 'none') {
        LD.sfx.playTrapSfx(tr.sfxActivation);
      }

      tr.trapsToActivate.forEach((trapId, i) => {
        const delay = tr.delayPerTrap[i] || 0;
        const setIdx = tr.setEffectPerTrap[i];
        if (delay > 0) {
          this.delayedActions.push({ timer: delay, type: 'trap', trapId, setIdx, activator: activatorPlayer });
        } else {
          this.activateTrap(trapId, setIdx, activatorPlayer);
        }
      });

      tr.triggersToEnable.forEach((trigId, i) => {
        const delay = tr.delayTriggerEnable[i] || 0;
        if (delay > 0) {
          this.delayedActions.push({ timer: delay, type: 'setTrigger', triggerId: trigId, enabled: true });
        } else {
          (this.triggersById.get(trigId) || []).forEach((t) => (t.enabled = true));
        }
      });

      tr.triggersToDisable.forEach((trigId, i) => {
        const delay = tr.delayTriggerDisable[i] || 0;
        if (delay > 0) {
          this.delayedActions.push({ timer: delay, type: 'setTrigger', triggerId: trigId, enabled: false });
        } else {
          (this.triggersById.get(trigId) || []).forEach((t) => (t.enabled = false));
        }
      });

      tr.objectsToEnable.forEach((objId, i) => {
        const delay = tr.delayTrapEnable[i] || 0;
        if (delay > 0) {
          this.delayedActions.push({ timer: delay, type: 'setObject', trapId: objId, enabled: true });
        } else {
          (this.trapsById.get(objId) || []).forEach((o) => (o.enabled = true));
        }
      });

      tr.objectsToDisable.forEach((objId, i) => {
        const delay = tr.delayTrapDisable[i] || 0;
        if (delay > 0) {
          this.delayedActions.push({ timer: delay, type: 'setObject', trapId: objId, enabled: false });
        } else {
          (this.trapsById.get(objId) || []).forEach((o) => (o.enabled = false));
        }
      });

      tr.objectsToHide.forEach((objId) => {
        (this.trapsById.get(objId) || []).forEach((o) => (o.visible = false));
      });
      tr.objectsToShow.forEach((objId) => {
        (this.trapsById.get(objId) || []).forEach((o) => (o.visible = true));
      });
    }

    activateTrap(trapId, newEffectIndex, activatorPlayer = null) {
      const targets = this.trapsById.get(trapId) || [];

      for (const o of targets) {
        if (!o.effects.length) continue;

        if (newEffectIndex !== undefined && newEffectIndex !== null) {
          if (newEffectIndex > 0) {
            o.effectIndex = newEffectIndex;
          } else if (newEffectIndex < 0) {
            o.effectIndex = o.effectIndex <= o.effects.length ? o.effectIndex : 1;
          }
        }

        const eff = o.effects[o.effectIndex - 1];
        if (!eff) continue;
        o.effectIndex += 1;

        const val = eff.value || {};
        const sfxVal =
          val.sfx_activation !== undefined
            ? val.sfx_activation
            : val['~sfx_activation'] !== undefined
            ? val['~sfx_activation']
            : 'whoosh';

        if (eff.type === 'OBJ-EFFECT_MOVE') {
          const dx = val.x_move || 0;
          const dy = -(val.y_move || 0);
          const dur = val.duration !== undefined ? val.duration : 0;
          if (val.is_carry_platform) o.isCarryPlatform = true;
          o.patrol = null;
          o.moveWrap = null;
          o.autoMove = null;
          o.moveToHero = null;

          // The runner's door and moving platforms can follow one object
          // and animate their own offset at the same time.
          if (o.followObject) {
            const f = o.followObject;
            f.startX = f.offsetX;
            f.startY = f.offsetY;
            f.targetX = f.offsetX + dx;
            f.targetY = f.offsetY + dy;
            f.durationX = f.durationY = dur;
            f.elapsed = 0;
            if (dur <= 0) {
              f.offsetX = f.targetX;
              f.offsetY = f.targetY;
            }
          } else if (dur <= 0.0001) {
            o.x += dx;
            o.y += dy;
            o.activeAnim = null;
          } else {
            o.activeAnim = {
              startX: o.x,
              startY: o.y,
              targetX: o.x + dx,
              targetY: o.y + dy,
              elapsed: 0,
              duration: dur,
            };
          }
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_SCALE') {
          const tsx = val.x_scale !== undefined ? val.x_scale : 1;
          const tsy = val.y_scale !== undefined ? val.y_scale : 1;
          const dur = val.duration || 0;
          if (dur <= 0.0001) {
            this.applyObjectScale(o, tsx, tsy);
            o.scaleAnim = null;
          } else {
            o.enabled = true;
            if (o.sprite !== 'none') o.visible = true;
            o.scaleAnim = {
              startSX: o.scaleX !== undefined ? o.scaleX : o.w / o.baseW,
              startSY: o.scaleY !== undefined ? o.scaleY : o.h / o.baseH,
              targetSX: tsx,
              targetSY: tsy,
              elapsed: 0,
              duration: dur,
            };
          }
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_MOVEWRAP') {
          o.activeAnim = null;
          o.patrol = null;
          o.isCarryPlatform = val.is_carry_platform !== undefined ? !!val.is_carry_platform : true;
          o.moveWrap = {
            vx: val.x_move || 0,
            vy: -(val.y_move || 0),
            xEnd: val.x_end_position || 0,
            xReappear: val.x_reappear_position || 0,
            yEnd: val.y_end_position || 0,
            yReappear: val.y_reappear_position || 0,
          };
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_TRANSFORM') {
          if (val.pos_modify) {
            // Absolute markers use map pixels (left, bottom), just like authored spawns.
            // Relative movement, by contrast, uses a positive-up displacement.
            const relative = val.pos_type === 'relative';
            const targetCx = relative ? o.x + o.w / 2 + (val.pos_x ?? 0) : (val.pos_x ?? 0) + o.baseW / 2;
            // Absolute Y is measured in the bottom viewport. In tall maps
            // the conveyor's reset marker must stay in its original lane.
            const targetCy = relative ? o.y + o.h / 2 - (val.pos_y ?? 0)
              : this.mapHeight - HEIGHT + (val.pos_y ?? 0) - o.baseH / 2;
            o.x = targetCx - o.w * 0.5;
            o.y = targetCy - o.h * 0.5;
            o.activeAnim = null;
            o.patrol = null;
          }
          if (val.rot_modify) {
            if (val.rot_type === 'relative') o.rot += val.rot_degrees || 0;
            else o.rot = val.rot_degrees || 0;
          }
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_AUTO-MOVE') {
          o.autoMove = {
            vx: (val.x_speed || 0) * 12,
            vy: -(val.y_speed || 0) * 12,
            ignoreCollision: val.ignore_collision ?? !!o.compareCheck,
            stopped: false,
          };
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_RHYTHM') {
          const trigIds = parseNumbers(val.triggers_to_activate);
          const interval = val.interval || 1;
          if (trigIds.length > 0 && interval > 0) {
            const initDelay = val.ignore_starting_delay ? 0.001 : interval * 0.5;
            this.rhythmTimers.push({
              timer: initDelay,
              interval,
              trigIds,
              activator: activatorPlayer,
            });
          }
        } else if (eff.type === 'OBJ-EFFECT_RANDOM_SELECTOR') {
          const trigIds = parseNumbers(val.triggers_to_activate);
          if (trigIds.length > 0) {
            const chosen = trigIds[Math.floor(this.nextRandom() * trigIds.length)];
            this.fireTriggerById(chosen, activatorPlayer, false);
          }
        } else if (eff.type === 'OBJ-EFFECT_PLAYER_VANISH') {
          const vis = !!val.is_visible;
          const targetPlayers = activatorPlayer ? [activatorPlayer] : this.players;
          for (const pl of targetPlayers) {
            const target = vis ? 1 : 0;
            pl.fade = val.duration > 0 ? { start: pl.alpha, target, duration: val.duration, elapsed: 0 } : null;
            if (!pl.fade) pl.alpha = target;
          }
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_SCREENSHAKE') {
          this.addShake(val.intensity || 1.5, val.duration || 0.3);
        } else if (eff.type === 'OBJ-EFFECT_BALL') {
          const rideable = o.collisionEffect === 'pushable';
          const vx = val.init_x_speed ?? (rideable ? 0 : val.max_x_speed ?? 60);
          const vy = -(val.init_y_speed ?? 0) * (rideable ? 8 : 1);
          o.ball = {
            vx, vy,
            grav: (val.init_gravitational_force ?? val.gravitational_force ?? 20) * 12,
            maxX: Math.max(Math.abs(vx), Math.abs(val.max_x_speed ?? 80) * 4),
            maxY: Math.max(Math.abs(vy), Math.abs(val.max_y_speed ?? 80) *
              (rideable || o.collisionEffect === 'spring' ? 8 : 4)),
            bounce: val.bounciness ?? (rideable ? 1 : 0.78),
            bounceTrigs: parseNumbers(val.triggers_to_activate_on_bounce),
          };
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_PATROL') {
          const spd = val.speed !== undefined ? val.speed : 0;
          o.activeAnim = null;
          if (spd <= 0) {
            o.patrol = null;
          } else {
            if (val.is_carry_platform) o.isCarryPlatform = true;
            const xStart = val.x_start !== undefined ? val.x_start : o.x + o.w * 0.5;
            const xEnd = val.x_end !== undefined ? val.x_end : xStart;
            o.patrol = {
              xStart,
              xEnd,
              targetX: xStart,
              speed: spd * 16,
            };
          }
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_REVOLVE') {
          if (val.active === false) {
            o.revolve = null;
          } else {
            const anchor = this.findObjectByRef(val.center_object) || o;
            const acx = anchor.x + anchor.w * 0.5;
            const acy = anchor.y + anchor.h * 0.5;
            const ocx = o.x + o.w * 0.5;
            const ocy = o.y + o.h * 0.5;
            const curDist = Math.hypot(ocx - acx, ocy - acy);
            o.revolve = {
              anchorId: val.center_object,
              angle: Math.atan2(ocy - acy, ocx - acx),
              dist: curDist,
              distTarget: val.distance_target !== undefined ? val.distance_target : curDist,
              distSpeed: val.distance_change_speed !== undefined ? val.distance_change_speed : 32,
              spinSpeed: ((val.spin_speed !== undefined ? val.spin_speed : -30) * Math.PI) / 180,
            };
          }
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_ROTATE') {
          // Unlike rotate_sprite (decoration), the lever's collision shape
          // and objects attached to it rotate with the lever.
          o.rotationSpeed = val.speed ?? 0;
          if (val.instant !== undefined) o.rot = val.instant;
          if (val.add_offset !== undefined) o.rot += val.add_offset;
          if (val.snap !== undefined && !o.rotationSpeed) o.rot = val.snap;
          if (val.is_carry_platform !== undefined) o.isCarryPlatform = !!val.is_carry_platform;
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_FOLLOW-HERO') {
          const tp = activatorPlayer || this.player;
          const previous = o.followHero?.player;
          if (previous?.disguise === o) previous.disguise = null;
          const followX = val.x_follow !== false;
          const followY = val.y_follow !== false;
          o.followHero = val.is_following !== false && tp && (followX || followY) ? {
            player: tp,
            x: followX,
            y: followY,
            dx: val.retain_offset ? o.x + o.w / 2 - tp.x - tp.w / 2 : 0,
            dy: val.retain_offset ? o.y + o.h / 2 - tp.y - tp.h / 2 : 0,
          } : null;
          // Non-solid stand-ins are parked outside the room until the swap.
          if (o.followHero && followX && followY && !val.retain_offset &&
              o.collisionEffect === 'none' && ['spike', 'door', 'button'].includes(o.sprite)) {
            tp.disguise = o;
            this.alignDisguise(tp);
          }
        } else if (eff.type === 'OBJ-EFFECT_MOVE-TO-HERO') {
          o.moveToHero = val.speed === 0 || (val.x_move === false && val.y_move === false) ? null : {
            speed: val.speed ?? 60,
            xMove: val.x_move !== false,
            yMove: val.y_move !== undefined ? !!val.y_move : true,
            rotate: !!val.rotate_towards,
            rotationOffset: val.rotation_offset ?? 0,
            continueWhenReached: !!val.continue_when_reached,
            mayChangeDir: val.may_change_direction !== undefined ? !!val.may_change_direction : true,
            dirX: null,
            dirY: null,
          };
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_FOLLOW-OBJECT') {
          const targetObj = this.findObjectByRef(val.target);
          if (!targetObj) continue;
          const keep = targetObj && val.retain_current_offset;
          // For an invisible ceiling following a pushable, keep the lower
          // edge above its guide with enough room to jump onto the block.
          if (keep && !o.followObject && !o.visible && o.collisionEffect === 'ground' &&
              o.h > TILE && !o.rot && this.pushables.includes(targetObj)) {
            const stack = this.followers.filter(b => b.trapIndex === o.trapIndex &&
              !b.visible && b.collisionEffect === 'ground' && b.enabled);
            const top = Math.min(...stack.map(b => b.prevY));
            const bottom = Math.max(...stack.map(b => b.prevY + b.h));
            if (stack.length > 1) o.y -= (o.h - TILE) / 2 + bottom - top;
          }
          const startX = o.x + o.w / 2 - targetObj.x - targetObj.w / 2;
          const startY = o.y + o.h / 2 - targetObj.y - targetObj.h / 2;
          const targetX = keep ? startX : (val.x_offset_to_target ?? 0);
          const targetY = keep ? startY : -(val.y_offset_to_target ?? 0);
          o.followObject = {
            targetId: val.target,
            xFollow: val.x_follow !== false,
            yFollow: val.y_follow !== false,
            startX, startY, targetX, targetY, elapsed: 0,
            durationX: val.x_duration ?? 0, durationY: val.y_duration ?? 0,
            offsetX: val.x_duration ? startX : targetX,
            offsetY: val.y_duration ? startY : targetY,
            angle: targetObj.rot,
          };
        } else if (eff.type === 'OBJ-EFFECT_GRAVITY') {
          o.gravityObj = {
            vy: 0,
            grav: (val.gravity_intensity || 12) * 32,
            maxV: val.max_velocity || 300,
          };
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_PUSHABLE-BLOCK') {
          if (o.collisionEffect === 'spring') o.springTop = true;
          o.collisionEffect = 'pushable';
          o.canPush = val.is_pushable !== false;
          o.checkSides = val.do_sides_check !== false;
          o.fallLimit = Math.abs(val.fallspeed ?? PHYSICS.max_fall);
          o.vy = -(val.initial_fall_speed ?? 0);
        } else if (eff.type === 'OBJ-EFFECT_VANISH') {
          const vis = !!val.is_visible;
          const dur = val.duration || 0;
          if (dur <= 0.01) {
            o.visible = vis;
            o.alpha = vis ? 1 : 0;
          } else {
            o.vanishAnim = { targetVis: vis, elapsed: 0, duration: dur, startAlpha: o.alpha !== undefined ? o.alpha : 1 };
            o.visible = true;
          }
          LD.sfx.playTrapSfx(sfxVal);
        } else if (eff.type === 'OBJ-EFFECT_SPRITE') {
          if (val.sprite) o.sprite = val.sprite;
        } else if (eff.type === 'OBJ-EFFECT_SCALE-HERO') {
          const sx = val.x_target_scale !== undefined ? val.x_target_scale : 1;
          const sy = val.y_target_scale !== undefined ? val.y_target_scale : 1;
          const dur = val.duration || 0;
          const targetsP = activatorPlayer ? [activatorPlayer] : this.players;
          for (const pl of targetsP) {
            if (dur <= 0.0001) {
              const bottomY = pl.y + pl.h;
              const cx = pl.x + pl.w * 0.5;
              pl.scaleX = sx;
              pl.scaleY = sy;
              pl.w = scaledCollider(PHYSICS.collider_w, sx);
              pl.h = scaledCollider(PHYSICS.collider_h, sy);
              pl.x = cx - pl.w * 0.5;
              pl.y = pl.gravityDir > 0 ? bottomY - pl.h : pl.y;
              pl.scaleAnim = null;
              this.resolvePlayerSolidOverlap(pl);
            } else {
              pl.scaleAnim = {
                startSX: pl.scaleX || 1,
                startSY: pl.scaleY || 1,
                targetSX: sx,
                targetSY: sy,
                elapsed: 0,
                duration: dur,
              };
            }
          }
        } else if (eff.type === 'OBJ-EFFECT_SNAP-HERO') {
          const tp = activatorPlayer || this.players[0];
          if (tp) {
            tp.controller = o;
            o.x = tp.x + tp.w * 0.5 - o.w * 0.5;
            o.y = tp.y + tp.h * 0.5 - o.h * 0.5;
          }
        } else if (eff.type === 'OBJ-EFFECT_CAMERA-MANIPULATOR') {
          if (val.follow_target !== undefined) this.camFollowTarget = val.follow_target;
          if (val.autoscrolling_speed_x !== undefined) this.camAutoScrollX = val.autoscrolling_speed_x / 60;
          if (val.autoscrolling_speed_y !== undefined) this.camAutoScrollY = -val.autoscrolling_speed_y / 60;
        } else if (eff.type === 'OBJ-EFFECT_ZERO_GRAV_MOVE') {
          o.zeroGrav = {
            vx: 0,
            vy: 0,
            angle: -Math.PI / 2,
            turn: (val.rotation_speed ?? 132) * Math.PI / 180,
            gravity: -(val.y_gravity ?? 0),
            bounce: val.bounciness ?? val.bouncyness ?? 0,
            maxSpeed: val.max_speed ?? 90,
            thrust: val.thrust_speed ?? 50,
            decel: val.deceleration ?? 20,
          };
        } else if (eff.type === 'OBJ-EFFECT_COMPARE') {
          const cmp = {
            targetId: val.target,
            axisX: !!(val.axis_to_check && val.axis_to_check.x),
            basedOn: val.compare_based_on || 'position',
            op: val.comparison || 'equals',
            checkOnce: !!val.check_once,
            trueTrigs: parseNumbers(val.triggers_to_activate_when_true),
            falseTrigs: parseNumbers(val.triggers_to_activate_when_false),
          };
          if (cmp.checkOnce) {
            this.evaluateCompare(o, cmp);
          } else {
            o.compareCheck = cmp;
          }
        } else if (eff.type === 'OBJ-EFFECT_SAVECHECK') {
          if (this.callbacks.hasCompleted?.(this.levelIndex)) {
            for (const tid of parseNumbers(val.triggers_to_check_when_true)) {
              this.fireTriggerById(tid, activatorPlayer, false);
            }
          }
        } else if (eff.type === 'OBJ-EFFECT_ON-KEYS-COLLECTED') {
          const req = val.required_keys || 1;
          if (this.keysCollected >= req) {
            parseNumbers(val.triggers_to_activate).forEach((tid) => this.fireTriggerById(tid, activatorPlayer, false));
          }
        } else if (eff.type === 'OBJ-EFFECT_LABEL') {
          if (val.display_text) {
            o.labelText = val.display_text;
            o.visible = true;
          }
        } else if (eff.type === 'OBJ-EFFECT_KEY_COUNTER_LABEL') {
          o.isKeyCounter = true;
          o.visible = true;
        } else if (eff.type === 'ENEMY') {
          o.enemyWalk = {
            walking: val.is_walking !== undefined ? !!val.is_walking : true,
            dir: val.lookdirection_right ? 1 : -1,
            speed: val.walk_speed !== undefined ? val.walk_speed : 48,
          };
        } else if (eff.type === 'SOKO') {
          o.isCarryPlatform = val.is_carry_platform !== undefined ? !!val.is_carry_platform : true;
          o.sokoBlock = {
            dist: val.move_distance !== undefined ? val.move_distance : 16,
            dur: val.move_duration !== undefined ? val.move_duration : 0.2,
            cooldown: val.move_cooldown !== undefined ? val.move_cooldown : 0.5,
            disabledInputs: parseList(val.disabled_inputs),
            rotAngle: val.input_rotate_angle || 0,
            doRotate: !!val.do_rotate,
            xClamp: parseClamp(val.x_clamp),
            yClamp: parseClamp(val.y_clamp),
            isMoving: false,
            cooldownTimer: 0,
            moveAnim: null,
          };
        } else if (eff.type === 'HERO') {
          const targetsP = activatorPlayer ? [activatorPlayer] : this.players;
          for (const p of targetsP) {
            this.applyHeroProps(p, val);
          }
        }
      }
    }

    doJump(p, jumpHeight, playSound) {
      // Exact Design_277: zero Y velocity before applying full jump impulse (even during coyote!)
      p.vy = -jumpHeight * p.gravityDir;
      p.grounded = false;
      p.jumpActive = true;
      p.coyoteTimer = 0;
      p.jumpBufferTimer = 0;
      if (playSound) LD.sfx.jump();
    }

    killPlayer(p) {
      if (p.dead || this.roundEnded) return;
      // In online versus, the remote player's death/respawn is authoritative from peer snapshots.
      if (this.onlineLocalSlot !== null && p.id !== this.onlineLocalSlot) return;
      p.dead = true;
      p.enabled = false;
      p.vx = 0;
      p.vy = 0;
      LD.sfx.death();
      this.addShake(3.5, 0.35);
      // Bouncing body-part debris chunks (ActorEvents_590 -> ActorType 592!)
      this.spawnParticles(p.x + p.w * 0.5, p.y + p.h * 0.5, 10, p.color, 165, true);

      if (this.twoPlayer) {
        p.respawnDelay = this.isPodium ? 0 : 0.25;
        return;
      }

      this.roundEnded = true;
      this.deathTimer = 0.38;
      if (this.levelDef.levelProps?.cancel_delays_upon_defeat) this.delayedActions.length = 0;
      this.awaitingRetry = false;
      this.levelDeaths += 1;
      if (this.callbacks.onDeath) {
        this.callbacks.onDeath(this.levelDeaths);
      }
    }

    winLevel(door, p) {
      if (this.roundEnded) return;
      // In online versus, only the local player reaching the door ends the local simulation;
      // remote victories arrive authoritatively via server round_start / match_end.
      if (this.onlineLocalSlot !== null && p.id !== this.onlineLocalSlot) return;
      this.roundEnded = true;
      p.won = true;
      p.enabled = false;
      this.winDoor = door;
      this.winPlayerIdx = p.id;
      this.winTimer = 0.52;
      this.doorClosePlayed = false;
      this.addShake(1.6, 0.22);
      LD.sfx.doorEnter();
      this.spawnParticles(door.x + door.w * 0.5, door.y + door.h * 0.5, 10, '#fcf965', 95, false);
    }

    update(dt) {
      if (this.paused || !this.players.length) return;
      this.elapsed += dt;

      if (this.shakeTime > 0) {
        this.shakeTime = Math.max(0, this.shakeTime - dt);
      }

      if (this.jumpTriggerTimer > 0) {
        this.jumpTriggerTimer = Math.max(0, this.jumpTriggerTimer - dt);
      }

      // Spawn-in converging particles
      for (let i = this.spawnParticlesList.length - 1; i >= 0; i--) {
        const sp = this.spawnParticlesList[i];
        sp.elapsed += dt;
        if (sp.elapsed >= sp.duration) this.spawnParticlesList.splice(i, 1);
      }

      // Death/win particles (with solid ground bounce for death debris!)
      for (let i = this.particles.length - 1; i >= 0; i--) {
        const pt = this.particles[i];
        const nx = pt.x + pt.vx * dt;
        const ny = pt.y + pt.vy * dt;
        pt.vy += 580 * dt;
        if (pt.bounce) {
          let hitGround = false;
          for (const g of this.groundRects) {
            if (nx + pt.size > g.x && nx < g.x + g.w && ny + pt.size > g.y && ny < g.y + g.h) {
              if (pt.vy > 0 && pt.y + pt.size <= g.y + 4) {
                pt.y = g.y - pt.size;
                pt.vy = -pt.vy * 0.42;
                pt.vx *= 0.72;
                hitGround = true;
              } else {
                pt.vx = -pt.vx * 0.5;
              }
              break;
            }
          }
          if (!hitGround) {
            pt.x = nx;
            pt.y = ny;
          }
        } else {
          pt.x = nx;
          pt.y = ny;
        }
        pt.life -= dt;
        if (pt.life <= 0) this.particles.splice(i, 1);
      }

      if (this.roundEnded) {
        if (this.winTimer > 0) {
          this.winTimer -= dt;
          if (!this.doorClosePlayed && this.winTimer <= 0.16) {
            this.doorClosePlayed = true;
            LD.sfx.doorClose();
          }
          if (this.winTimer <= 0 && this.callbacks.onWin) {
            this.callbacks.onWin(this.levelIndex, this.winPlayerIdx);
          }
        } else if (this.deathTimer > 0) {
          this.deathTimer -= dt;
          if (this.deathTimer <= 0) {
            this.awaitingRetry = true;
          }
        }
        this.clearEdgeInputs();
        return;
      }

      // 2-Player Versus 3-2-1-GO countdown
      if (this.countdownActive) {
        for (const p of this.players) {
          if (p.spawnTimer > 0) {
            p.spawnTimer = Math.max(0, p.spawnTimer - dt);
            if (p.spawnTimer <= 0) p.enabled = true;
          }
        }
        this.countdownTimer -= dt;
        if (this.countdownTimer <= 0) {
          this.countdownStep += 1;
          if (this.countdownStep <= 2) {
            this.countdownTimer = 0.55;
            LD.sfx.uiClick();
          } else if (this.countdownStep === 3) {
            // GO! Unlock player controls immediately, keep "GO!" visible briefly
            this.countdownTimer = 0.45;
            this.countdownActive = false;
            LD.sfx.spring();
          }
        }
        this.clearEdgeInputs();
        return;
      } else if (this.countdownStep === 3 && this.countdownTimer > 0) {
        this.countdownTimer = Math.max(0, this.countdownTimer - dt);
      }

      // Trigger wakeup countdown
      for (const tr of this.triggers) {
        if (tr.wakeupTimer > 0) tr.wakeupTimer = Math.max(0, tr.wakeupTimer - dt);
      }

      // Level-wide jump triggers
      if (this.levelJumpTriggers.length > 0 && this.jumpTriggerTimer <= 0) {
        if (this.inputs[0].jumpPressed || (this.twoPlayer && this.inputs[1].jumpPressed)) {
          // A jump is one event. A trigger enabled by this event is only
          // eligible on the next jump, not later in this same traversal.
          const ready = this.levelJumpTriggers.flatMap(id => this.triggersById.get(id) || [])
            .filter(tr => tr.enabled);
          for (const tr of ready) this.fireTrigger(tr, true, this.players[0]);
          this.jumpTriggerTimer = this.jumpTriggerCooldown;
        }
      }

      // Delayed actions
      // Dispatch simultaneous commands in authored order, leaving commands
      // enqueued by their callbacks for the next simulation tick.
      if (this.delayedActions.length) {
        const due = [];
        let keep = 0;
        for (const act of this.delayedActions) {
          act.timer -= dt;
          if (act.timer <= 1e-9) due.push(act);
          else this.delayedActions[keep++] = act;
        }
        this.delayedActions.length = keep;
        for (const act of due) {
          if (act.type === 'trap') {
            this.activateTrap(act.trapId, act.setIdx, act.activator);
          } else if (act.type === 'trigger') {
            this.fireTriggerById(act.triggerId, act.activator, false);
          } else if (act.type === 'setTrigger') {
            (this.triggersById.get(act.triggerId) || [])
              .forEach((t) => (t.enabled = act.enabled));
          } else if (act.type === 'setObject') {
            (this.trapsById.get(act.trapId) || [])
              .forEach((o) => (o.enabled = act.enabled));
          }
        }
      }

      // Rhythm timers (OBJ-EFFECT_RHYTHM)
      for (const rt of this.rhythmTimers) {
        rt.timer -= dt;
        if (rt.timer <= 0) {
          rt.timer += rt.interval;
          for (const tid of rt.trigIds) {
            this.fireTriggerById(tid, rt.activator, false);
          }
        }
      }

      // Animate all objects
      for (const o of this.objects) {
        o.prevX = o.x;
        o.prevY = o.y;
        if (o.springAnimTimer > 0) o.springAnimTimer = Math.max(0, o.springAnimTimer - dt);
        if (o.warpCooldown > 0) o.warpCooldown = Math.max(0, o.warpCooldown - dt);
        if (o.rotateSprite) o.visualAngle += ((o.rotateSprite * Math.PI) / 180) * dt;
        if (o.rotationSpeed) o.rot += o.rotationSpeed * dt;
        if (o.buttonCooldownTimer > 0) {
          o.buttonCooldownTimer -= dt;
          if (o.buttonCooldownTimer <= 0) {
            o.buttonPressed = false;
          }
        }

        if (o.activeAnim) {
          o.activeAnim.elapsed += dt;
          const t = Math.min(1, o.activeAnim.elapsed / o.activeAnim.duration);
          o.x = o.activeAnim.startX + (o.activeAnim.targetX - o.activeAnim.startX) * t;
          o.y = o.activeAnim.startY + (o.activeAnim.targetY - o.activeAnim.startY) * t;
          if (t >= 1) {
            o.x = o.activeAnim.targetX;
            o.y = o.activeAnim.targetY;
            o.activeAnim = null;
          }
        }

        if (o.scaleAnim) {
          o.scaleAnim.elapsed += dt;
          const t = Math.min(1, o.scaleAnim.elapsed / o.scaleAnim.duration);
          const sx = o.scaleAnim.startSX + (o.scaleAnim.targetSX - o.scaleAnim.startSX) * t;
          const sy = o.scaleAnim.startSY + (o.scaleAnim.targetSY - o.scaleAnim.startSY) * t;
          this.applyObjectScale(o, sx, sy);
          if (t >= 1) {
            this.applyObjectScale(o, o.scaleAnim.targetSX, o.scaleAnim.targetSY);
            o.scaleAnim = null;
          }
        }

        if (o.moveWrap) {
          const mw = o.moveWrap;
          o.x += mw.vx * dt;
          o.y += mw.vy * dt;
          const cx = o.x + o.w * 0.5;
          const cy = o.y + o.h * 0.5;
          if ((mw.vx < 0 && cx <= mw.xEnd) || (mw.vx > 0 && cx >= mw.xEnd)) {
            o.x = mw.xReappear - o.w * 0.5;
          }
          if ((mw.vy < 0 && cy <= mw.yEnd) || (mw.vy > 0 && cy >= mw.yEnd)) {
            o.y = mw.yReappear - o.h * 0.5;
          }
        }

        if (o.autoMove && !o.autoMove.stopped) {
          o.x += o.autoMove.vx * dt;
          o.y += o.autoMove.vy * dt;
          if (!o.autoMove.ignoreCollision) {
            const obstacles = o.collisionEffect === 'explosion' ? this.getSolidRects() : this.groundRects;
            for (const g of obstacles) {
              if (contact(o, g)) {
                o.autoMove.stopped = true;
                if (o.collisionEffect === 'explosion') {
                  o.enabled = o.visible = false;
                  o.moveToHero = null;
                  this.spawnParticles(o.x + o.w / 2, o.y + o.h / 2, 8, '#ffb336', 100);
                  this.addShake(1.5, 0.15);
                } else if (o.collisionEffect === 'explosion_dud' && o.autoMove.vy > 0) {
                  o.y = g.y - o.h;
                }
                break;
              }
            }
          }
        }

        if (o.ball && !o.drivesHero) {
          const b = o.ball;
          b.vy += b.grav * dt;
          b.vy = Math.max(-b.maxY, Math.min(b.maxY, b.vy));
          b.vx = Math.max(-b.maxX, Math.min(b.maxX, b.vx));
          o.x += b.vx * dt;
          for (const g of this.groundRects) {
            if (aabb(o, g)) {
              if (b.vx > 0) o.x = g.x - o.w;
              else if (b.vx < 0) o.x = g.x + g.w;
              b.vx = -b.vx;
              break;
            }
          }
          o.y += b.vy * dt;
          for (const g of this.groundRects) {
            if (aabb(o, g)) {
              if (b.vy > 0) {
                o.y = g.y - o.h;
                b.vy = -Math.abs(b.maxY * b.bounce);
                b.bounceTrigs.forEach((tid) => this.fireTriggerById(tid, null, false));
              } else if (b.vy < 0) {
                o.y = g.y + g.h;
                b.vy = (b.grav < 0 ? b.maxY : Math.abs(b.vy)) * b.bounce;
                if (b.grav < 0) b.bounceTrigs.forEach(tid => this.fireTriggerById(tid, null, false));
              }
              break;
            }
          }
        }

        if (o.patrol) {
          const pt = o.patrol;
          const cx = o.x + o.w * 0.5;
          const dx = pt.targetX - cx;
          const step = pt.speed * dt;
          if (Math.abs(dx) <= step) {
            o.x = pt.targetX - o.w * 0.5;
            pt.targetX = pt.targetX === pt.xStart ? pt.xEnd : pt.xStart;
          } else {
            o.x += Math.sign(dx) * step;
          }
        }

        if (o.sokoBlock) {
          const sb = o.sokoBlock;
          if (sb.moveAnim) {
            sb.moveAnim.elapsed += dt;
            const t = Math.min(1, sb.moveAnim.elapsed / Math.max(0.001, sb.moveAnim.dur));
            if (sb.doRotate) {
              o.rot = sb.moveAnim.startRot + (sb.moveAnim.targetRot - sb.moveAnim.startRot) * t;
            } else {
              o.x = sb.moveAnim.startX + (sb.moveAnim.targetX - sb.moveAnim.startX) * t;
              o.y = sb.moveAnim.startY + (sb.moveAnim.targetY - sb.moveAnim.startY) * t;
            }
            if (t >= 1) {
              sb.moveAnim = null;
              sb.cooldownTimer = sb.cooldown;
              if (sb.cooldownTimer <= 0) sb.isMoving = false;
            }
          } else if (sb.cooldownTimer > 0) {
            sb.cooldownTimer -= dt;
            if (sb.cooldownTimer <= 0) sb.isMoving = false;
          } else if (!sb.isMoving && this.inputs[0]) {
            const inp0 = this.inputs[0];
            const lp = inp0.left && !sb.disabledInputs.includes('left');
            const rp = inp0.right && !sb.disabledInputs.includes('right');
            const up = inp0.jump && !sb.disabledInputs.includes('jump');
            let dx = lp === rp ? 0 : lp ? -1 : 1;
            let dy = dx === 0 && up ? 1 : 0;
            if (sb.rotAngle) {
              const rad = (sb.rotAngle * Math.PI) / 180;
              const rx = Math.round(dx * Math.cos(rad) - dy * Math.sin(rad));
              const ry = Math.round(dx * Math.sin(rad) + dy * Math.cos(rad));
              dx = rx;
              dy = ry;
            }
            if (dx !== 0 || dy !== 0) {
              const cx = o.x + o.w * 0.5;
              const cyUp = this.mapHeight - (o.y + o.h * 0.5);
              let blocked = false;
              if (sb.xClamp) {
                if (dx < 0 && cx <= sb.xClamp[0]) blocked = true;
                if (dx > 0 && cx >= sb.xClamp[1]) blocked = true;
              }
              if (sb.yClamp) {
                if (dy > 0 && cyUp >= sb.yClamp[1]) blocked = true;
                if (dy < 0 && cyUp <= sb.yClamp[0]) blocked = true;
              }
              if (!blocked) {
                sb.isMoving = true;
                if (sb.doRotate) {
                  sb.moveAnim = {
                    startRot: o.rot,
                    targetRot: o.rot + dx * sb.dist,
                    elapsed: 0,
                    dur: sb.dur,
                  };
                } else {
                  sb.moveAnim = {
                    startX: o.x,
                    startY: o.y,
                    targetX: o.x + (dx && sb.xClamp ? Math.min(sb.xClamp[1], Math.max(sb.xClamp[0], cx + dx * sb.dist)) - cx : dx * sb.dist),
                    targetY: o.y - (dy && sb.yClamp ? Math.min(sb.yClamp[1], Math.max(sb.yClamp[0], cyUp + dy * sb.dist)) - cyUp : dy * sb.dist),
                    elapsed: 0,
                    dur: sb.dur,
                  };
                }
              }
            }
          }
        }

        if (o.compareCheck) {
          this.evaluateCompare(o, o.compareCheck);
        }

        if (o.revolve) {
          const rv = o.revolve;
          const anchor = this.findObjectByRef(rv.anchorId);
          if (anchor) {
            rv.angle += rv.spinSpeed * dt;
            if (rv.dist < rv.distTarget) rv.dist = Math.min(rv.distTarget, rv.dist + rv.distSpeed * dt);
            else if (rv.dist > rv.distTarget) rv.dist = Math.max(rv.distTarget, rv.dist - rv.distSpeed * dt);
            const acx = anchor.x + anchor.w * 0.5;
            const acy = anchor.y + anchor.h * 0.5;
            o.x = acx + Math.cos(rv.angle) * rv.dist - o.w * 0.5;
            o.y = acy + Math.sin(rv.angle) * rv.dist - o.h * 0.5;
          }
        }

        if (o.followHero && o.followHero.player.disguise !== o) {
          const f = o.followHero;
          if (f.x) o.x = f.player.x + f.player.w / 2 + f.dx - o.w / 2;
          if (f.y) o.y = f.player.y + f.player.h / 2 + f.dy - o.h / 2;
        }

        if (o.moveToHero && this.player) {
          const mt = o.moveToHero;
          const dx = mt.xMove ? this.player.x + this.player.w * 0.5 - (o.x + o.w * 0.5) : 0;
          const dy = mt.yMove ? this.player.y + this.player.h * 0.5 - (o.y + o.h * 0.5) : 0;
          const dist = Math.hypot(dx, dy);
          if (dist > 1e-8 && (mt.mayChangeDir || mt.dirX === null)) {
            mt.dirX = dx / dist;
            mt.dirY = dy / dist;
            if (mt.rotate) o.rot = Math.atan2(dy, dx) * 180 / Math.PI + mt.rotationOffset;
          }
          if (mt.dirX !== null) {
            const step = mt.continueWhenReached ? mt.speed * dt : Math.min(dist, mt.speed * dt);
            o.x += mt.dirX * step;
            o.y += mt.dirY * step;
          }
        }

        if (o.gravityObj) {
          const go = o.gravityObj;
          go.vy = Math.min(go.maxV, go.vy + go.grav * dt);
          o.y += go.vy * dt;
          for (const g of this.groundRects) {
            if (aabb(o, g)) {
              o.y = g.y - o.h;
              go.vy = 0;
              break;
            }
          }
        }

        // A pushable collider can wait inside scenery until its scripted
        // block/ball effect starts. Do not drop a dormant stack at spawn.
        if (o.collisionEffect === 'pushable' && o.enabled && !o.ball &&
            (o.fallLimit !== undefined || o.enemyWalk)) {
          o.vy = Math.min(o.fallLimit ?? PHYSICS.max_fall, (o.vy || 0) + PHYSICS.gravity_intensity * dt);
          o.y += o.vy * dt;
          for (const shape of o.checkSides === false ? this.groundRects : this.getSolidRects()) {
            const g = contact(o, shape);
            if (g) {
              if (o.vy > 0 && o.prevY + o.h <= g.y + 3) o.y = g.y - o.h;
              else if (o.vy < 0 && o.prevY >= g.y + g.h - 3) o.y = g.y + g.h;
              else continue;
              o.vy = 0;
              break;
            }
          }
        }

        if (o.vanishAnim) {
          const va = o.vanishAnim;
          va.elapsed += dt;
          const t = Math.min(1, va.elapsed / va.duration);
          o.alpha = va.startAlpha + ((va.targetVis ? 1 : 0) - va.startAlpha) * t;
          if (t >= 1) {
            o.visible = va.targetVis;
            o.vanishAnim = null;
          }
        }

        if (o.enabled && o.enemyWalk && o.enemyWalk.walking) {
          const ew = o.enemyWalk;
          o.x += ew.dir * ew.speed * dt;
          for (const g of this.groundRects) {
            if (aabb(o, g)) {
              if (ew.dir > 0) o.x = g.x - o.w;
              else o.x = g.x + g.w;
              ew.dir = -ew.dir;
              break;
            }
          }
        }
      }

      // Resolve attachments after their targets have moved, even where the
      // follower occurs first in the level file.
      for (const o of this.followers) {
        const f = o.followObject;
        if (!f) continue;
        const target = this.findObjectByRef(f.targetId);
        f.elapsed += dt;
        const tx = f.durationX > 0 ? Math.min(1, f.elapsed / f.durationX) : 1;
        const ty = f.durationY > 0 ? Math.min(1, f.elapsed / f.durationY) : 1;
        f.offsetX = f.startX + (f.targetX - f.startX) * tx;
        f.offsetY = f.startY + (f.targetY - f.startY) * ty;
        const angle = (target.rot - f.angle) * Math.PI / 180;
        const cos = Math.cos(angle), sin = Math.sin(angle);
        if (f.xFollow) o.x = target.x + (target.w - o.w) / 2 + f.offsetX * cos - f.offsetY * sin;
        if (f.yFollow) o.y = target.y + (target.h - o.h) / 2 + f.offsetX * sin + f.offsetY * cos;
      }

      for (const o of this.pushables) {
        if (!o.enabled || o.collisionEffect !== 'pushable') continue;
        for (const btn of this.buttons) {
          if (btn.enabled && !btn.buttonPressed && this.hitsObject(o, btn)) {
            this.pressButton(btn, o.sprite === 'enemy' ? 'enemy' : 'pushable', null);
          }
        }
      }

      for (const o of this.enemyCandidates) {
        if (!o.enabled || (!o.enemyWalk && !o.moveToHero && o.sprite !== 'enemy')) continue;
        for (const tr of this.enemyTriggers) {
          if (tr.enabled && tr.wakeupTimer <= 0 && contact(this.getObjectCollider(o), tr.rotated || tr)) {
            this.fireTrigger(tr, true, null);
          }
        }
      }

      // Update players (including individual Versus respawn!)
      for (const p of this.players) {
        if (p.dead) {
          const isRemoteOnline = this.onlineLocalSlot !== null && p.id !== this.onlineLocalSlot;
          if (!isRemoteOnline && this.twoPlayer && p.respawnDelay > 0) {
            p.respawnDelay -= dt;
            if (p.respawnDelay <= 0) {
              p.dead = false;
              p.x = p.initX;
              p.y = p.initY;
              p.vx = 0;
              p.vy = 0;
              p.grounded = false;
              p.spawnTimer = PHYSICS.spawn_duration;
              p.enabled = false;
              this.spawnConvergeParticles(p);
              LD.sfx.levelLoad();
            }
          }
          continue;
        }
        if (p.spawnTimer > 0) {
          p.spawnTimer -= dt;
          if (p.spawnTimer <= 0) {
            p.spawnTimer = 0;
            p.enabled = true;
          }
          continue;
        }
        if (p.fade) {
          const f = p.fade;
          f.elapsed += dt;
          const t = Math.min(1, f.elapsed / f.duration);
          p.alpha = f.start + (f.target - f.start) * t;
          if (t >= 1) p.fade = null;
        }
        if (p.warpAnim) {
          const wa = p.warpAnim;
          wa.elapsed += dt;
          if (wa.phase === 'burst') {
            const t = Math.min(1, wa.elapsed / wa.burstDur);
            const ease = 1 - Math.pow(1 - t, 3); // EASING_OUTCUBIC
            for (const pt of wa.particles) {
              pt.x = wa.startX + (pt.bx - wa.startX) * ease;
              pt.y = wa.startY + (pt.by - wa.startY) * ease;
            }
            if (t >= 1) {
              wa.phase = 'move';
              wa.elapsed = 0;
            }
          } else {
            const t = Math.min(1, wa.elapsed / wa.moveDur);
            const ease = t * t * t; // EASING_INCUBIC
            for (const pt of wa.particles) {
              pt.x = pt.bx + (wa.destX - pt.bx) * ease;
              pt.y = pt.by + (wa.destY - pt.by) * ease;
            }
            if (t >= 1) {
              p.x = wa.destX - p.w * 0.5;
              p.y = wa.destY - p.h * 0.5;
              p.vx = 0;
              p.vy = 0;
              p.warpAnim = null;
              p.warpCooldown = 0.08;
            }
          }
          continue;
        }
        const inp = this.twoPlayer ? this.inputs[p.id] : this.inputs[0];
        if (p.scaleAnim) {
          p.scaleAnim.elapsed += dt;
          const t = Math.min(1, p.scaleAnim.elapsed / p.scaleAnim.duration);
          const sx = p.scaleAnim.startSX + (p.scaleAnim.targetSX - p.scaleAnim.startSX) * t;
          const sy = p.scaleAnim.startSY + (p.scaleAnim.targetSY - p.scaleAnim.startSY) * t;
          const bottomY = p.y + p.h;
          const cx = p.x + p.w * 0.5;
          p.scaleX = sx;
          p.scaleY = sy;
          p.w = scaledCollider(PHYSICS.collider_w, sx);
          p.h = scaledCollider(PHYSICS.collider_h, sy);
          p.x = cx - p.w * 0.5;
          p.y = p.gravityDir > 0 ? bottomY - p.h : p.y;
          this.resolvePlayerSolidOverlap(p);
          if (t >= 1) p.scaleAnim = null;
        }
        if (this.onlineLocalSlot !== null && p.id !== this.onlineLocalSlot) {
          // Remote online player position is driven smoothly by authoritative peer snapshots
          // in the controller, so local physics must not fight over x/y. Keep grounded/animation & triggers.
          if (p.scaleAnim) {
            p.scaleAnim.elapsed += dt;
            if (p.scaleAnim.elapsed >= p.scaleAnim.duration) p.scaleAnim = null;
          }
          const nearGround = this.isPlayerNearGround(p);
          const absVy = Math.abs(p.vy || 0);
          p.grounded = absVy < 12 && (nearGround || absVy < 1);
          if (p.forceRunAnim || (p.grounded && Math.abs(p.vx) > 5)) {
            p.animTime += dt * 22;
          } else {
            p.animTime = 0;
          }
          this.checkInteractions(p);
          if (p.disguise) this.alignDisguise(p);
          p.prevX = p.x;
          p.prevY = p.y;
          continue;
        }
        this.updateSinglePlayer(p, inp, dt);
        if (p.disguise) this.alignDisguise(p);
        if (this.roundEnded) break;
      }

      // Camera scrolling for levels larger than 528x336
      if (this.mapWidth > WIDTH || this.mapHeight > HEIGHT) {
        if (this.camAutoScrollX || this.camAutoScrollY) {
          this.camX += this.camAutoScrollX * dt;
          this.camY += this.camAutoScrollY * dt;
        } else {
          let target =
            this.onlineLocalSlot !== null && this.players[this.onlineLocalSlot]
              ? this.players[this.onlineLocalSlot]
              : this.player;
          if (this.camFollowTarget !== null) {
            const obj = this.findObjectByRef(this.camFollowTarget);
            if (obj) target = obj;
          }
          if (target) {
            const tx = target.x + target.w * 0.5 - WIDTH * 0.5;
            const ty = target.y + target.h * 0.5 - HEIGHT * 0.5;
            this.camX += (tx - this.camX) * Math.min(1, dt * 10);
            this.camY += (ty - this.camY) * Math.min(1, dt * 10);
          }
        }
        this.camX = Math.max(0, Math.min(Math.max(0, this.mapWidth - WIDTH), this.camX));
        this.camY = Math.max(0, Math.min(Math.max(0, this.mapHeight - HEIGHT), this.camY));
      } else {
        this.camX = 0;
        this.camY = 0;
      }

      this.clearEdgeInputs();
    }

    alignDisguise(p) {
      const o = p.disguise;
      o.x = p.x + (p.w - o.w) / 2;
      o.y = p.gravityDir > 0 ? p.y + p.h - o.h : p.y;
    }

    isPlayerNearGround(p) {
      const gDir = p.gravityDir || 1;
      const probeY = gDir > 0 ? p.y + p.h : p.y;
      const eps = 3;
      const checkRect = (r) => {
        if (p.x + p.w <= r.x + 0.5 || p.x >= r.x + r.w - 0.5) return false;
        const surfaceY = gDir > 0 ? r.y : r.y + r.h;
        return Math.abs(probeY - surfaceY) <= eps;
      };
      for (const r of this.groundRects) {
        if (checkRect(r)) return true;
      }
      for (const o of this.objects) {
        if (!o.enabled) continue;
        if (o.collisionEffect === 'ground' || o.collisionEffect === 'oneway' ||
            (o.collisionEffect === 'explosion_dud' && o.autoMove?.stopped)) {
          if (checkRect(this.getObjectCollider(o))) return true;
        }
      }
      return false;
    }

    getSolidRects() {
      const solids = this.solidBuffer;
      solids.length = 0;
      for (const rect of this.groundRects) solids.push(rect);
      for (const o of this.objects) {
        if (o.enabled && (o.collisionEffect === 'ground' ||
            (o.collisionEffect === 'explosion_dud' && o.autoMove?.stopped))) {
          if (!o.rot && !o.colliderRadius && o.w === o.cw && o.h === o.ch) {
            solids.push(o);
          } else {
            const box = this.getObjectCollider(o);
            box.body = o;
            solids.push(box);
          }
        }
      }
      return solids;
    }

    resolvePlayerSolidOverlap(p) {
      const solids = this.getSolidRects();
      for (let pass = 0; pass < 3; pass++) {
        let moved = false;
        for (const shape of solids) {
          const b = contact(p, shape);
          if (!b) continue;
          const pushLeft = p.x + p.w - b.x;
          const pushRight = b.x + b.w - p.x;
          const pushUp = p.y + p.h - b.y;
          const pushDown = b.y + b.h - p.y;
          const minX = Math.min(pushLeft, pushRight);
          const minY = Math.min(pushUp, pushDown);
          if (minX <= minY) {
            if (minX < Math.min(p.w, b.w) + 0.5) {
              p.x += pushRight <= pushLeft ? pushRight : -pushLeft;
              moved = true;
            }
          } else if (minY < Math.min(p.h, b.h) + 0.5) {
            p.y += pushUp <= pushDown ? -pushUp : pushDown;
            moved = true;
          }
        }
        if (!moved) break;
      }
    }

    // Grid rooms move one tile per command, independently of platform gravity.
    updateGridPlayer(p, inp, dt, solids) {
      if (!p.gridMove) {
        const dx = Number(inp.right) - Number(inp.left);
        const dy = dx ? 0 : Number(inp.down) - Number(inp.jump);
        if (!dx && !dy) return;
        const x = p.x + dx * TILE, y = p.y + dy * TILE;
        if (solids.some(b => contact({ x, y, w: p.w, h: p.h }, b))) return;
        p.gridMove = { x, y, remaining: 0.145 };
        if (dx) p.facing = dx;
      }
      const m = p.gridMove;
      const t = Math.min(1, dt / m.remaining);
      p.x += (m.x - p.x) * t;
      p.y += (m.y - p.y) * t;
      m.remaining -= dt;
      if (m.remaining <= 0) p.gridMove = null;
    }

    // A motion proxy owns velocity, but the hero remains the collision/trigger actor.
    updateControlledPlayer(p, inp, dt, solids) {
      const obj = p.controller;
      const z = obj.zeroGrav;
      const velocity = z || obj.ball;
      p.x = obj.x + (obj.w - p.w) / 2;
      p.y = obj.y + (obj.h - p.h) / 2;
      if (!velocity) return;
      if (z) {
        z.angle += (Number(inp.right) - Number(inp.left)) * z.turn * dt;
        if (inp.jump) {
          z.vx += Math.cos(z.angle) * z.thrust * dt;
          z.vy += Math.sin(z.angle) * z.thrust * dt;
        } else {
          const drag = Math.max(0, 1 - z.decel * dt / (Math.hypot(z.vx, z.vy) || 1));
          z.vx *= drag;
          z.vy *= drag;
        }
        z.vy += z.gravity * dt;
        const limit = Math.max(1, Math.hypot(z.vx, z.vy) / (z.maxSpeed || 1));
        z.vx /= limit;
        z.vy /= limit;
      } else {
        velocity.vy += velocity.grav * dt;
      }
      for (const axis of ['x', 'y']) {
        const v = axis === 'x' ? 'vx' : 'vy';
        const size = axis === 'x' ? 'w' : 'h';
        p[axis] += velocity[v] * dt;
        for (const shape of solids) {
          const b = contact(p, shape);
          if (!b) continue;
          const low = b[axis] - p[size], high = b[axis] + b[size];
          const side = p[axis] - low < high - p[axis] ? -1 : 1;
          const depth = side < 0 ? p[axis] - low : high - p[axis];
          if (depth > Math.abs(velocity[v] * dt) + 0.5) continue;
          p[axis] = side < 0 ? low : high;
          velocity[v] = side * Math.abs(velocity[v]) * (z ? z.bounce : 1);
          if (!z && b.sokoBlock) {
            // Impact position steers the rebound off a paddle.
            const other = axis === 'x' ? 'y' : 'x';
            const width = axis === 'x' ? 'h' : 'w';
            const offset = (p[other] + p[width]/2 - b[other]) / b[width] - 0.5;
            const speed = Math.hypot(velocity.vx, velocity.vy);
            const angle = Math.max(-1, Math.min(1, offset * 1.8));
            velocity[v] = side * speed * Math.cos(angle);
            velocity[axis === 'x' ? 'vy' : 'vx'] = speed * Math.sin(angle);
          }
          break;
        }
      }
      obj.x = p.x + (p.w - obj.w) / 2;
      obj.y = p.y + (p.h - obj.h) / 2;
    }

    updateSinglePlayer(p, inp, dt) {
      p.prevX = p.x;
      p.prevY = p.y;
      if (p.warpCooldown > 0) p.warpCooldown = Math.max(0, p.warpCooldown - dt);
      const gDir = p.gravityDir;
      const solids = this.getSolidRects();
      if (!p.controller && p.snapTarget != null) {
        const target = this.findObjectByRef(p.snapTarget);
        if (target?.revolve || target?.activeAnim || target?.followObject) p.controller = target;
      }
      if (p.controller) {
        this.updateControlledPlayer(p, inp, dt, solids);
        return this.checkInteractions(p);
      }
      if (p.soko) {
        this.updateGridPlayer(p, inp, dt, solids);
        return this.checkInteractions(p);
      }
      const oneWays = this.oneWays;
      const pushables = this.pushables;
      for (const pb of pushables) {
        if (!pb.enabled || !pb.ball || !p.grounded) continue;
        if (p.x + p.w > pb.prevX && p.x < pb.prevX + pb.w &&
            Math.abs(p.y + p.h - pb.prevY) < 0.01) {
          p.y = pb.y - p.h;
          p.x += pb.x - pb.prevX;
          break;
        }
      }

      // 1. Carry platform movement & moving wall push
      for (const shape of solids) {
        const body = shape.body || shape;
        if (body.prevX === undefined) continue;
        const dx = body.x - body.prevX;
        const dy = body.y - body.prevY;
        if (dx === 0 && dy === 0 && !body.rotationSpeed) continue;
        const hit = contact(p, shape);
        const o = hit || shape;
        if (!hit && (shape.axes || shape.radius)) continue;

        const onTop =
          gDir > 0
            ? Math.abs(p.y + p.h - (o.y - dy)) <= 2.5
            : Math.abs(p.y - (o.y - dy + o.h)) <= 2.5;
        const overlapX = p.x + p.w > o.x - dx + 0.3 && p.x < o.x - dx + o.w - 0.3;
        if (p.grounded && onTop && overlapX) {
          if (body.isCarryPlatform) p.x += dx;
          p.y = gDir > 0 ? o.y - p.h : o.y + o.h;
        } else if (hit) {
          const penLeft = p.x + p.w - o.x;
          const penRight = o.x + o.w - p.x;
          const penTop = p.y + p.h - o.y;
          const penBottom = o.y + o.h - p.y;
          const minX = Math.min(penLeft, penRight);
          const minY = Math.min(penTop, penBottom);
          if (minY < minX) {
            if (penTop < penBottom) p.y = o.y - p.h;
            else p.y = o.y + o.h;
          } else {
            if (penLeft < penRight) p.x = o.x - p.w;
            else p.x = o.x + o.w;
          }
        }
      }

      // 2. Boom movement check + Jump buffer + jump / jetpack execution (exact official player2.script!)
      if (p.boomMovement && p.boomMovement.length > 0) {
        if (
          (p.boomMovement.includes('left') && inp.left) ||
          (p.boomMovement.includes('right') && inp.right) ||
          ((p.boomMovement.includes('jump') || p.boomMovement.includes('up')) && inp.jump)
        ) {
          this.killPlayer(p);
          return;
        }
      }

      if (p.autoJumpInterval > 0) {
        p.autoJumpTimer -= dt;
        if (p.autoJumpTimer <= 0 && (p.grounded || p.airjumpsLeft > 0)) {
          p.autoJumpTimer = p.autoJumpInterval;
          this.doJump(p, p.jumpHeight, true);
        }
      }
      if (inp.jumpPressed) p.jumpBufferTimer = PHYSICS.jump_buffer_duration;
      else if (p.jumpBufferTimer > 0) p.jumpBufferTimer = Math.max(0, p.jumpBufferTimer - dt);

      const jetpackActive = p.jetpack && inp.jump && !p.disabledInputs.includes('jump');
      if (!p.jetpack && p.jumpBufferTimer > 0 && !p.disabledInputs.includes('jump') && p.autoJumpInterval === 0) {
        const canJump = p.grounded || p.coyoteTimer > 0 || p.airjumpsLeft > 0;
        if (canJump) {
          if (!p.grounded && p.coyoteTimer <= 0 && p.airjumpsLeft > 0 && p.airjumpsLeft < 999) {
            p.airjumpsLeft -= 1;
          }
          this.doJump(p, p.jumpHeight, true);
          if (p.flipGravityOnJump) {
            p.gravityDir = -p.gravityDir;
          }
        }
      }

      // 3. Gravity / Jetpack thrust (exact official player2.script lines 794-806: mutually exclusive!)
      if (jetpackActive) {
        p.vy -= p.jetpackPower * gDir * dt;
        p.grounded = false;
      } else {
        p.vy += p.gravityIntensity * gDir * dt;
      }
      const jetMax = jetpackActive ? p.jetpackMaxSpeed : 99999;
      if (gDir > 0 && p.gravityIntensity > 0) {
        p.vy = Math.max(-jetMax, Math.min(p.maxFall, p.vy));
      } else {
        p.vy = Math.max(-p.maxFall, Math.min(jetMax, p.vy));
      }

      // 4. Horizontal acceleration & official Defold deceleration (player2.script lines 830-858)
      let leftHeld = inp.left && !p.disabledInputs.includes('left');
      let rightHeld = inp.right && !p.disabledInputs.includes('right');
      if (p.reverseControls) {
        const tmp = leftHeld;
        leftHeld = rightHeld;
        rightHeld = tmp;
      }
      let moveInput = leftHeld === rightHeld ? 0 : leftHeld ? -1 : 1;
      if (p.autoRun) {
        moveInput = p.autoRun === 'left' ? -1 : 1;
      }
      // Automatic runners specify a world direction, not a local input.
      if (gDir < 0 && !p.autoRun) moveInput = -moveInput;

      const airMult = p.grounded ? 1 : p.airborneSlowMultiplier || 1;
      if (moveInput !== 0) {
        p.facing = moveInput;
        p.vx += dt * p.acceleration * moveInput;
        if (!p.grounded && airMult !== 1) p.vx *= airMult;
        if (p.grounded) {
          p.footstepTimer += dt;
          if (p.footstepTimer >= PHYSICS.footstep_duration) {
            p.footstepTimer = 0;
            LD.sfx.step();
          }
        }
      } else {
        const dec = (p.jetpack && !p.grounded ? 100 : p.deceleration) * dt;
        if (Math.abs(p.vx) <= dec) p.vx = 0;
        else p.vx -= Math.sign(p.vx) * dec;
      }
      const effMaxSpd = p.maxSpeed * airMult;
      const minVx = -(p.maxSpeedLeft > 0 ? p.maxSpeedLeft : effMaxSpd);
      const maxVx = p.maxSpeedRight > 0 ? p.maxSpeedRight : effMaxSpd;
      if (p.vx < minVx) p.vx = minVx;
      if (p.vx > maxVx) p.vx = maxVx;

      // 5. Move X
      p.x += p.vx * dt;
      for (const pb of pushables) {
        if (!pb.enabled || pb.collisionEffect !== 'pushable') continue;
        if (!pb.ball && p.vx !== 0 && aabb(p, pb)) {
          if (pb.springTop && p.vy >= 0) {
            this.doJump(p, PHYSICS.spring_jump_height, false);
            pb.springAnimTimer = 0.2;
            LD.sfx.spring();
          }
          const pushDx = p.vx > 0 ? p.x + p.w - pb.x : p.x - (pb.x + pb.w);
          const nextPb = { x: pb.x + pushDx, y: pb.y, w: pb.w, h: pb.h };
          let blocked = pb.canPush === false;
          for (const b of pb.checkSides === false ? [] : solids) {
            if (contact(nextPb, b)) { blocked = true; break; }
          }
          if (!blocked) {
            pb.x += pushDx;
          } else {
            if (p.vx > 0) p.x = pb.x - p.w;
            else if (p.vx < 0) p.x = pb.x + pb.w;
            p.vx = 0;
          }
        }
      }
      for (const shape of solids) {
        const b = contact(p, shape);
        if (b) {
          // A grounded actor can move up a slope, but not through its side.
          // At 60 Hz the semi-implicit jump apex is just below the
          // continuous one. Allow a subpixel step onto a thin ledge at
          // the apex, only when already travelling over its top edge.
          if (!shape.axes && !shape.radius && b.h < TILE / 2 &&
              gDir > 0 && p.jumpActive && Math.abs(p.vy) < 20 &&
              p.y + p.h - b.y <= 1 && p.y < b.y) {
            p.y = b.y - p.h;
            p.vy = 0;
            continue;
          }
          if ((shape.axes || shape.radius) && p.grounded) {
            const rise = gDir > 0 ? p.y + p.h - b.y : b.y + b.h - p.y;
            if (rise <= Math.abs(p.x - p.prevX) + 0.01) {
              p.y -= gDir * rise;
              continue;
            }
          }
          if (p.vx > 0 && p.prevX + p.w <= b.x + 2) {
            p.x = b.x - p.w;
            p.vx = 0;
          } else if (p.vx < 0 && p.prevX >= b.x + b.w - 2) {
            p.x = b.x + b.w;
            p.vx = 0;
          } else if (p.vx !== 0) {
            const pushRight = b.x + b.w - p.x;
            const pushLeft = p.x + p.w - b.x;
            if (pushRight < pushLeft && pushRight <= 12) p.x = b.x + b.w;
            else if (pushLeft <= 12) p.x = b.x - p.w;
            else p.x = p.prevX;
            p.vx = 0;
          }
        }
      }

      // 6. Move Y
      const wasGrounded = p.grounded;
      p.grounded = false;
      p.y += p.vy * dt;
      for (const shape of solids) {
        let b = contact(p, shape);
        // Follow a descending surface instead of repeatedly falling off it.
        if (!b && (shape.axes || shape.radius) && wasGrounded && p.vy * gDir >= 0) {
          const step = Math.abs(p.x - p.prevX);
          const below = contact({ x: p.x, y: p.y + step * gDir, w: p.w, h: p.h }, shape);
          if (below && (gDir > 0 ? below.y >= p.y + p.h - 1e-6 : below.y + below.h <= p.y + 1e-6)) b = below;
        }
        if (b) {
          if (p.vy > 0 && p.prevY + p.h <= b.y + 4) {
            p.y = b.y - p.h;
            p.vy = 0;
            if (gDir > 0) {
              p.grounded = true;
              p.jumpActive = false;
              p.airjumpsLeft = p.airjumps;
            }
          } else if (p.vy < 0 && p.prevY >= b.y + b.h - 4) {
            p.y = b.y + b.h;
            p.vy = 0;
            if (gDir < 0) {
              p.grounded = true;
              p.jumpActive = false;
              p.airjumpsLeft = p.airjumps;
            }
          } else {
            const pushUp = p.y + p.h - b.y;
            const pushDown = b.y + b.h - p.y;
            if (pushUp <= pushDown && pushUp <= 12) {
              p.y = b.y - p.h;
              if (gDir > 0 && p.vy >= 0) {
                p.grounded = true;
                p.jumpActive = false;
                p.airjumpsLeft = p.airjumps;
              }
            } else if (pushDown <= 12) {
              p.y = b.y + b.h;
              if (gDir < 0 && p.vy <= 0) {
                p.grounded = true;
                p.jumpActive = false;
                p.airjumpsLeft = p.airjumps;
              }
            } else {
              p.y = p.prevY;
            }
            p.vy = 0;
          }
        }
      }
      for (const platform of oneWays) {
        if (!platform.enabled || platform.collisionEffect !== 'onewayplatform') continue;
        const ow = this.getObjectCollider(platform);
        const top = ow.y;
        const previousTop = top - (platform.y - platform.prevY);
        if (gDir > 0 && p.vy >= 0 && p.prevY + p.h <= previousTop + 0.01 &&
            p.y + p.h >= top && p.x + p.w > ow.x && p.x < ow.x + ow.w) {
          p.y = ow.y - p.h;
          p.vy = 0;
          p.grounded = true;
          p.jumpActive = false;
          p.airjumpsLeft = p.airjumps;
        }
      }
      for (const pb of pushables) {
        if (!pb.enabled || pb.collisionEffect !== 'pushable') continue;
        if (p.vy >= 0 && p.prevY + p.h <= Math.max(pb.y, pb.prevY) + 3 && aabb(p, pb)) {
          p.y = pb.y - p.h;
          p.vy = 0;
          p.grounded = true;
          p.jumpActive = false;
          p.airjumpsLeft = p.airjumps;
          if (pb.springTop) {
            this.doJump(p, PHYSICS.spring_jump_height, false);
            pb.springAnimTimer = 0.2;
            LD.sfx.spring();
          }
        }
      }

      // 7. Exact coyote time (0.055s)
      if (!p.grounded && wasGrounded && !p.jumpActive) {
        p.coyoteTimer = PHYSICS.coyote_duration;
      } else if (p.coyoteTimer > 0) {
        p.coyoteTimer = Math.max(0, p.coyoteTimer - dt);
      }
      if (p.grounded) p.coyoteTimer = 0;
      p.wasGrounded = p.grounded;

      if (p.forceRunAnim || (p.grounded && Math.abs(p.vx) > 5)) {
        // Exact official run animation speed: 22 FPS from hero.a.texturesetc!
        p.animTime += dt * 22;
      } else {
        p.animTime = 0;
      }

      this.checkInteractions(p);
    }

    pressButton(o, actor, player) {
      const list = o.specials.filter(s => s.type === 'BUTTON');
      const bp = list[o.classIndex]?.value || {};
      if (bp.allowed_activators && !parseList(bp.allowed_activators).includes(actor)) return;
      o.buttonPressed = true;
      o.buttonCooldownTimer = bp.reset_cooldown ?? 0;
      if (o.buttonCooldownTimer > 0 && o.classIndex + 1 < list.length) o.classIndex++;
      LD.sfx.playTrapSfx(bp.sfx_pressed ?? bp['~sfx_pressed'] ?? 'button');
      const delays = parseNumbers(bp.delay_per_trigger);
      parseNumbers(bp.triggers_to_activate).forEach((tid, i) => {
        if (delays[i] > 0) {
          this.delayedActions.push({ timer: delays[i], type: 'trigger', triggerId: tid, activator: player });
        } else {
          this.fireTriggerById(tid, player, false);
        }
      });
    }

    checkInteractions(p) {
      // 8. Positional triggers
      for (const tr of this.heroTriggers) {
        if (!tr.enabled || tr.wakeupTimer > 0) continue;
        const touchingRunSwitch = p.autoRun && tr.runSwitch && !tr.rotated &&
          p.y < tr.y + tr.h && p.y + p.h > tr.y &&
          (p.autoRun === 'right' ? p.x + p.w === tr.x : p.x === tr.x + tr.w);
        // A switch embedded in its own blocking tile cannot be entered.
        const atGate = !tr.rotated && p.y < tr.y + tr.h && p.y + p.h > tr.y &&
          (p.x + p.w === tr.x || p.x === tr.x + tr.w) &&
          tr.trapsToActivate.some(id => this.trapsById.get(id)?.some(o =>
            o.enabled && o.collisionEffect === 'ground' && o.y === tr.y && o.h === tr.h && aabb(o, tr) &&
            (o.x === p.x + p.w || o.x + o.w === p.x)));
        if (touchingRunSwitch || atGate || contact(p, tr.rotated || tr)) {
          this.fireTrigger(tr, true, p);
        }
      }

      // An instant warp of a motion proxy also relocates its rider.
      if (p.controller) {
        p.x = p.controller.x + (p.controller.w - p.w) / 2;
        p.y = p.controller.y + (p.controller.h - p.h) / 2;
      }

      // 9. Interactive objects (buttons, springs, keys, coins, death/spikes/saws, doors)
      for (const o of this.objects) {
        if (!o.enabled || o.drivesHero) continue;

        if (o.collisionEffect === 'button' && !o.buttonPressed) {
          if (this.hitsObject(p, o)) this.pressButton(o, 'hero', p);
        } else if (o.collisionEffect === 'spring') {
          if (this.hitsObject(p, o)) {
            this.doJump(p, PHYSICS.spring_jump_height, false);
            o.springAnimTimer = 0.2;
            LD.sfx.spring();
          }
        } else if (o.collisionEffect === 'key' && !o.collected) {
          if (this.hitsObject(p, o)) {
            o.collected = true;
            o.visible = false;
            p.hasKey = true;
            if (!this.twoPlayer && !this.savedKeys.has(this.levelDef.fid)) {
              this.savedKeys.add(this.levelDef.fid);
              this.keysCollected += 1;
              this.callbacks.onKey?.(this.levelDef.fid);
            }
            LD.sfx.key();
            this.spawnParticles(o.x + o.w * 0.5, o.y + o.h * 0.5, 10, '#fcf965', 100);
          }
        } else if (o.collisionEffect === 'coin' && !o.collected) {
          if (this.hitsObject(p, o)) {
            o.collected = true;
            o.visible = false;
            this.coinsCollected += 1;
            LD.sfx.coin();
            this.spawnParticles(o.x + o.w * 0.5, o.y + o.h * 0.5, 6, '#fcf965', 80);
            if (this.coinsTriggerAmount > 0 && this.coinsCollected >= this.coinsTriggerAmount) {
              this.coinsTriggersToActivate.forEach((tid) => this.fireTriggerById(tid, p, false));
            }
          }
        } else if (o.collisionEffect === 'warp' && !o.warpDone && o.warpCooldown <= 0 && !p.warpAnim && p.warpCooldown <= 0) {
          if (this.hitsObject(p, o)) {
            const warpList = o.specials.filter((s) => s.type === 'WARP');
            const wpSpec = warpList[o.classIndex] || warpList[warpList.length - 1];
            const wp = (wpSpec && wpSpec.value) || {};
            let dest = wp.warppoint ? this.findObjectByRef(wp.warppoint) : null;
            if (!dest) {
              const warps = this.objects.filter((w) => w.enabled && w.collisionEffect === 'warp' && w !== o);
              if (warps.length > 0) dest = warps[0];
            }
            if (dest) {
              const startX = o.x + o.w * 0.5;
              const startY = o.y + o.h * 0.5;
              const destX = dest.x + dest.w * 0.5;
              const destY = dest.y + dest.h * 0.5;

              if (wp.remain_active) {
                o.warpCooldown = 0.5;
                if (o.classIndex + 1 < warpList.length) o.classIndex += 1;
              } else {
                o.warpDone = true;
              }

              const trigIds = parseNumbers(wp.triggers_to_activate_on_warp);
              const delays = parseNumbers(wp.delay_per_trigger);
              trigIds.forEach((tid, idx) => {
                const d = delays[idx] || 0;
                if (d > 0) {
                  this.delayedActions.push({ timer: d, type: 'trigger', triggerId: tid, activator: p });
                } else {
                  this.fireTriggerById(tid, p, false);
                }
              });

              if (LD.sfx && LD.sfx.doorEnter) LD.sfx.doorEnter();
              else if (LD.sfx && LD.sfx.transition) LD.sfx.transition();

              p.gridMove = null;
              if (wp.skip_animation) {
                p.x = destX - p.w * 0.5;
                p.y = destY - p.h * 0.5;
                p.vx = 0;
                p.vy = 0;
                p.warpCooldown = 0.1;
              } else {
                const pts = [];
                for (let k = 0; k < 10; k++) {
                  const ang = Math.random() * Math.PI * 2;
                  const rad = 20 + Math.random() * 20;
                  pts.push({
                    x: startX,
                    y: startY,
                    bx: startX + Math.cos(ang) * rad,
                    by: startY + Math.sin(ang) * rad,
                  });
                }
                p.vx = 0;
                p.vy = 0;
                p.warpAnim = {
                  phase: 'burst',
                  elapsed: 0,
                  burstDur: 0.4,
                  moveDur: 0.3,
                  startX,
                  startY,
                  destX,
                  destY,
                  particles: pts,
                };
              }
              return;
            }
          }
        } else if (o.collisionEffect === 'death' || o.collisionEffect === 'explosion') {
          if (this.hitsObject(p, o)) {
            this.killPlayer(p);
            return;
          }
        } else if (o.collisionEffect === 'door') {
          if (this.hitsObject(p, o)) {
            this.winLevel(o, p);
            return;
          }
        }
      }

      // 10. Out of bounds / Wraparound
      if (p.wraparound) {
        if (p.x + p.w < 0) p.x = this.mapWidth - p.w;
        else if (p.x > this.mapWidth) p.x = 0;
        if (p.y + p.h < 0) p.y = this.mapHeight - p.h;
        else if (p.y > this.mapHeight) p.y = 0;
      } else if (p.y > this.mapHeight + 20 || p.y + p.h < -64 || p.x + p.w < -20 || p.x > this.mapWidth + 20) {
        this.killPlayer(p);
      }
    }
  }

  LD.TILE = TILE;
  LD.WIDTH = WIDTH;
  LD.HEIGHT = HEIGHT;
  LD.PHYSICS = PHYSICS;
  LD.GameEngine = GameEngine;
})(window);
