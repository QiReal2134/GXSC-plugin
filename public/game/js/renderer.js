(function (global) {
  'use strict';

  const LD = (global.LevelDevil = global.LevelDevil || {});

  const FONT = {
    A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
    B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
    C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
    D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
    E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
    F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
    G: ['01111', '10000', '10000', '10111', '10001', '10001', '01110'],
    H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
    I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
    J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
    K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
    L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
    M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
    N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
    O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
    P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
    Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
    R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
    S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
    T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
    U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
    V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
    W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
    X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
    Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
    Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
    '0': ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
    '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
    '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
    '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
    '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
    '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
    '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
    '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
    '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
    '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
    '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
    '!': ['00100', '00100', '00100', '00100', '00100', '00000', '00100'],
    '.': ['00000', '00000', '00000', '00000', '00000', '00100', '00100'],
    ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
    '/': ['00001', '00010', '00100', '00100', '01000', '10000', '00000'],
    ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  };

  function drawPixelText(ctx, text, x, y, scale, color, align = 'left', shadowColor = null) {
    const str = String(text).toUpperCase();
    const charW = 6 * scale;
    const totalW = str.length * charW - scale;
    let startX = Math.round(x);
    if (align === 'center') startX = Math.round(x - totalW / 2);
    else if (align === 'right') startX = Math.round(x - totalW);

    const drawPass = (ox, oy, fill) => {
      ctx.fillStyle = fill;
      for (let i = 0; i < str.length; i++) {
        const glyph = FONT[str[i]] || FONT[' '];
        const gx = startX + i * charW + ox;
        for (let r = 0; r < glyph.length; r++) {
          const row = glyph[r];
          for (let c = 0; c < row.length; c++) {
            if (row[c] === '1') {
              ctx.fillRect(Math.round(gx + c * scale), Math.round(y + r * scale + oy), Math.ceil(scale), Math.ceil(scale));
            }
          }
        }
      }
    };

    if (shadowColor) drawPass(0, scale, shadowColor);
    drawPass(0, 0, color);
  }

  // Exact official Level Devil 16x16 Hero frames extracted 1:1 from hero.a.texturesetc + hero.texturec
  // Every frame keeps its exact 16x16 cell coordinates (head rises 1px mid-stride, zero vertical drop!)
  const HERO_SPRITES = {
    idle: [
      '................',
      '................',
      '................',
      '......###.......',
      '......###.......',
      '......###.......',
      '.....#####......',
      '.....#####......',
      '.....#####......',
      '.....#####......',
      '.....#####......',
      '.....#####......',
      '.....#####......',
      '.....##.##......',
      '.....##.##......',
      '.....##.##......',
    ],
    jump: [
      '................',
      '................',
      '................',
      '......###.......',
      '......###.......',
      '......###.......',
      '....######......',
      '....######......',
      '....######......',
      '....######......',
      '.....#####......',
      '.....#######....',
      '...#########....',
      '...####...##....',
      '................',
      '................',
    ],
    // Exact 5-frame run sequence (frame_indices [3, 4, 4, 5, 6] at 22 fps!)
    run: [
      [
        '................',
        '................',
        '................',
        '......###.......',
        '......###.......',
        '......###.......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....######.....',
        '.....######.....',
        '.....##..##.....',
        '....##...##.....',
        '....##..........',
      ],
      [
        '................',
        '................',
        '......###.......',
        '......###.......',
        '......###.......',
        '....######......',
        '....######......',
        '....######......',
        '....######......',
        '.....#####......',
        '.....#######....',
        '...#########....',
        '...####...##....',
        '................',
        '................',
        '................',
      ],
      [
        '................',
        '................',
        '......###.......',
        '......###.......',
        '......###.......',
        '....######......',
        '....######......',
        '....######......',
        '....######......',
        '.....#####......',
        '.....#######....',
        '...#########....',
        '...####...##....',
        '................',
        '................',
        '................',
      ],
      [
        '................',
        '................',
        '......###.......',
        '......###.......',
        '......###.......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '....###.##......',
        '...###..##......',
        '....#...##......',
        '................',
      ],
      [
        '................',
        '................',
        '................',
        '......###.......',
        '......###.......',
        '......###.......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '.....#####......',
        '......####......',
        '......####......',
        '......###.......',
        '.......##.......',
      ],
    ],
  };

  function drawHeroFrame(ctx, rows, color, flipX) {
    ctx.fillStyle = color;
    // Sprite head center is at column 7 (cols 6,7,8), bottom row 15 sits at y = -1 (feet at y = 0)
    const pivotCol = 7;
    for (let r = 0; r < 16; r++) {
      const row = rows[r];
      const y = r - 16;
      for (let c = 0; c < 16; c++) {
        if (row[c] === '#') {
          const dx = flipX ? pivotCol - c : c - pivotCol;
          ctx.fillRect(dx, y, 1, 1);
        }
      }
    }
  }

  const CANVAS_W = 854;
  const CANVAS_H = 480;
  const GAME_SCALE = CANVAS_H / LD.HEIGHT; // 480 / 336
  const GAME_OFF_X = (CANVAS_W - LD.WIDTH * GAME_SCALE) * 0.5;

  // Official UI sprites extracted from Poki Level Devil 1.5.0
  const UI_ASSET_NAMES = [
    'island_c1', 'island_c2', 'island_c3',
    'title_fill', 'title_shadows', 'title_c2', 'title_c3',
    'portal_border', 'portal_fill', 'portal_floor', 'select_arrow',
    'boss_c1_border', 'boss_c1_fill', 'boss_c2_border', 'boss_c2_fill', 'boss_c3_border', 'boss_c3_fill',
    'warp_base', 'warp_hole', 'warp_idle', 'warp_selected',
    'tombstone_body', 'tombstone_ground',
    'chapter_btn_outline', 'chapter_btn_fill', 'chapter_btn_ground', 'chapter_btn_arrow',
    'nameplate_c1', 'nameplate_c2', 'nameplate_c3',
    'settings_icon', 'two_player_icon', 'creator_icon', 'banner_button',
  ];
  const UI_IMGS = {};
  const SPRITE_IMGS = {};
  let imagesInitialized = false;

  // Official gameplay sprites extracted 1:1 from Poki Level Devil 1.5.0 tile.texturec
  const GAME_SPRITE_NAMES = [
    'coin', 'sawblade', 'sawblade_2', 'warp', 'warp_1',
    'button', 'button_pressed', 'spike', 'spike_single',
    'spring', 'spring_extended', 'key', 'onewayplatform',
    'ball', 'ball_128', 'bomb', 'bullet', 'enemy', 'blackhole',
    'boss_eyes', 'boss_eyes_laugh', 'revolve_anchor', 'revolve_follower',
    'launcher',
  ];

  function ensureImages() {
    if (imagesInitialized) return;
    imagesInitialized = true;
    const base = LD.ASSET_BASE || '';
    const inlineUi = LD.INLINE_UI || {};
    const inlineSprites = LD.INLINE_SPRITES || {};
    for (const name of UI_ASSET_NAMES) {
      const img = new Image();
      img.src = inlineUi[name] || `${base}assets/ui/${name}.png`;
      UI_IMGS[name] = img;
    }
    for (const name of GAME_SPRITE_NAMES) {
      const img = new Image();
      img.src = inlineSprites[name] || `${base}assets/sprites/${name}.png`;
      SPRITE_IMGS[name] = img;
    }
  }

  const TINT_CACHE = new Map();
  function getTintedFrom(imgMap, prefix, key, color) {
    ensureImages();
    const img = imgMap[key];
    if (!img || !img.complete || img.naturalWidth === 0) return null;
    if (!color) return img;
    const ck = `${prefix}:${key}|${color}`;
    let c = TINT_CACHE.get(ck);
    if (!c) {
      c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const tctx = c.getContext('2d');
      tctx.imageSmoothingEnabled = false;
      tctx.drawImage(img, 0, 0);
      tctx.globalCompositeOperation = 'source-in';
      tctx.fillStyle = color;
      tctx.fillRect(0, 0, c.width, c.height);
      TINT_CACHE.set(ck, c);
    }
    return c;
  }

  function getTinted(key, color) {
    return getTintedFrom(UI_IMGS, 'ui', key, color);
  }

  function drawSpriteCentered(ctx, key, color, cx, cy, w, h, angleRad = 0, flip = 'none') {
    const src = getTintedFrom(SPRITE_IMGS, 'sp', key, color);
    if (!src) return false;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.translate(cx, cy);
    if (angleRad) ctx.rotate(angleRad);
    if (flip === 'horizontal') ctx.scale(-1, 1);
    ctx.drawImage(src, -w * 0.5, -h * 0.5, w, h);
    ctx.restore();
    return true;
  }

  function drawTinted(ctx, key, color, x, y, w, h, flipX = false) {
    const c = getTinted(key, color);
    if (!c) return false;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    if (flipX) {
      ctx.translate(Math.round(x + w), Math.round(y));
      ctx.scale(-1, 1);
      ctx.drawImage(c, 0, 0, Math.round(w), Math.round(h));
    } else {
      ctx.drawImage(c, Math.round(x), Math.round(y), Math.round(w), Math.round(h));
    }
    ctx.restore();
    return true;
  }

  function drawImg(ctx, key, x, y, w, h) {
    const img = UI_IMGS[key];
    if (!img || !img.complete || img.naturalWidth === 0) return false;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, Math.round(x), Math.round(y), Math.round(w), Math.round(h));
    return true;
  }

  const CHAPTER_THEMES = {
    1: {
      bg: '#6d1102',
      titleFill: '#d34f2b',
      titleShadow: '#2c0701',
      doorLocked: '#a2650f',
      doorUnlocked: '#feb854',
      doorNext: '#fcf965',
      doorSelected: '#6d1102',
      portalFloor: '#c57d17',
      btnBg: '#c57d17',
      btnShadow: '#945e11',
      btnIcon: '#fcf965',
      islandKey: 'island_c1',
      islandX: 43,
      islandY: 100,
      islandW: 997,
      islandH: 343,
      tombX: 715,
      tombY: 103,
      warpHole: '#7a4607',
      nameplateKey: 'nameplate_c1',
      nextBtn: { x: 681, y: 361, w: 84, h: 44, fill: '#7463e6', outline: '#5a49b3', ground: '#c57d17', arrow: '#a397f5', target: 2 },
      prevBtn: null,
    },
    2: {
      bg: '#340e6f',
      titleFill: '#5a49b3',
      titleShadow: '#1c024a',
      doorLocked: '#5a49b3',
      doorUnlocked: '#ae99f5',
      doorNext: '#fcf965',
      doorSelected: '#340e6f',
      portalFloor: '#8571f6',
      btnBg: '#5a49b3',
      btnShadow: '#3b2b8d',
      btnIcon: '#fcf965',
      islandKey: 'island_c2',
      islandX: 0,
      islandY: 104,
      islandW: 1040,
      islandH: 338,
      tombX: 717,
      tombY: 97,
      warpHole: '#3b2b8d',
      nameplateKey: 'nameplate_c2',
      nextBtn: { x: 681, y: 368, w: 84, h: 44, fill: '#a05741', outline: '#773521', ground: '#5a49b3', arrow: '#d89b7e', target: 3 },
      prevBtn: { x: 151, y: 355, w: 84, h: 44, fill: '#feb854', outline: '#c57d17', ground: '#5a49b3', arrow: '#fcf965', target: 1 },
    },
    3: {
      bg: '#2f1509',
      titleFill: '#a05741',
      titleShadow: '#1a0a03',
      doorLocked: '#b98951',
      doorUnlocked: '#f7d278',
      doorNext: '#fcf965',
      doorSelected: '#6d1102',
      portalFloor: '#a05741',
      btnBg: '#a05741',
      btnShadow: '#773521',
      btnIcon: '#fcf965',
      islandKey: 'island_c3',
      islandX: 20,
      islandY: 91,
      islandW: 898,
      islandH: 342,
      tombX: 744,
      tombY: 103,
      warpHole: '#5a2b19',
      nameplateKey: 'nameplate_c3',
      nextBtn: null,
      prevBtn: { x: 154, y: 358, w: 84, h: 44, fill: '#7463e6', outline: '#5a49b3', ground: '#a05741', arrow: '#a397f5', target: 2 },
    },
  };

  const MAP_NODES = [];

  const UI_RECTS = {
    start1P: { x: 118, y: 168, w: 98, h: 104 },
    start2P: { x: 312, y: 168, w: 98, h: 104 },

    // Exact 854x480 map screen button rects (matching level-select.guic & user screenshot)
    mapUnlock: { x: 18, y: 24, w: 160, h: 32 },
    mapRandom: { x: 18, y: 68, w: 117, h: 43 },
    mapSound: { x: 798, y: 24, w: 32, h: 32 },
    mapMode: { x: 798, y: 72, w: 32, h: 32 },

    // In-game 528x336 viewport HUD rects
    hudPause: { x: 10, y: 10, w: 24, h: 24 },
    hudExit: { x: 42, y: 10, w: 24, h: 24 },

    pauseResume: { x: 184, y: 128, w: 160, h: 26 },
    pauseRestart: { x: 184, y: 160, w: 160, h: 26 },
    pauseSound: { x: 184, y: 192, w: 160, h: 26 },
    pauseMap: { x: 184, y: 224, w: 160, h: 26 },

    victoryReplay: { x: 138, y: 234, w: 116, h: 28 },
    victoryMap: { x: 274, y: 234, w: 116, h: 28 },
  };

  // Preserve file order within each layer. At equal depth, terrain covers traps.
  const TILE_LAYER = { zPos: 0 };
  const layerOrder = o => o === TILE_LAYER ? 1 : o.sprite === 'ground' ? 2 : 0;

  class Renderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.canvas.width = CANVAS_W;
      this.canvas.height = CANVAS_H;
      this.ctx.imageSmoothingEnabled = false;
      this.time = 0;
    }

    beginGameViewport(ctx, sideColor) {
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = sideColor || '#2c0500';
      ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
      ctx.translate(GAME_OFF_X, 0);
      ctx.scale(GAME_SCALE, GAME_SCALE);
      ctx.beginPath();
      ctx.rect(0, 0, LD.WIDTH, LD.HEIGHT);
      ctx.clip();
    }

    endGameViewport(ctx) {
      ctx.restore();
    }

    tick(dt) {
      this.time += dt;
    }

    // ==================== 1. START SCREEN ====================
    renderStartScreen(selectedCard) {
      const ctx = this.ctx;
      this.beginGameViewport(ctx, '#6d1100');

      ctx.fillStyle = '#6d1100';
      ctx.fillRect(0, 0, LD.WIDTH, 110);

      ctx.fillStyle = '#ffab33';
      ctx.fillRect(0, 106, LD.WIDTH, LD.HEIGHT - 106);

      // Animated pixel flame wave
      ctx.fillStyle = '#ffab33';
      const step = 4;
      for (let x = 0; x < LD.WIDTH; x += step) {
        const wave =
          Math.sin(x * 0.09 + this.time * 4.5) * 5 +
          Math.sin(x * 0.23 - this.time * 7.2) * 4 +
          Math.cos(x * 0.39 + this.time * 3.1) * 3;
        const h = Math.max(4, Math.round(12 + wave));
        ctx.fillRect(x, 108 - h, step, h + 4);
      }

      drawPixelText(ctx, 'LEVEL DEVIL', LD.WIDTH / 2, 24, 5, '#d34f2a', 'center', '#2c0500');

      this.drawModeCard(ctx, UI_RECTS.start1P, '1 PLAYER', selectedCard === 0, 1);
      this.drawModeCard(ctx, UI_RECTS.start2P, '2 PLAYER', selectedCard === 1, 2);

      drawPixelText(ctx, 'ARROW / SPACE TO START', LD.WIDTH / 2, 304, 1.5, '#6d1100', 'center');
      this.endGameViewport(ctx);
    }

    drawModeCard(ctx, rect, label, active, playerCount) {
      const border = active ? '#d34f2a' : '#9e1501';
      const inner = active ? '#fcf965' : '#ed9970';
      const textCol = active ? '#fcf965' : '#ed9970';

      ctx.fillStyle = '#2c0500';
      ctx.fillRect(rect.x, rect.y + rect.h, rect.w, 4);

      ctx.fillStyle = border;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);

      const pad = 4;
      const barH = 28;
      ctx.fillStyle = inner;
      ctx.fillRect(rect.x + pad, rect.y + pad, rect.w - pad * 2, rect.h - barH - pad);

      // 3 pixel spikes
      ctx.fillStyle = border;
      const baseY = rect.y + rect.h - barH;
      const cx = rect.x + rect.w / 2;
      for (let i = -1; i <= 1; i++) {
        const sx = cx + i * 12;
        ctx.fillRect(sx - 5, baseY - 3, 10, 3);
        ctx.fillRect(sx - 3, baseY - 6, 6, 3);
        ctx.fillRect(sx - 1, baseY - 9, 2, 3);
      }

      if (playerCount === 1) {
        this.drawCardRunner(ctx, cx - 8, baseY - 40, active ? '#000000' : '#59392a');
      } else {
        this.drawCardRunner(ctx, cx - 22, baseY - 36, active ? '#000000' : '#9b3a3a');
        this.drawCardRunner(ctx, cx + 5, baseY - 42, active ? '#7b2218' : '#59392a');
      }

      drawPixelText(ctx, label, rect.x + rect.w / 2, rect.y + rect.h - 20, 1.8, textCol, 'center', '#2c0500');
    }

    drawCardRunner(ctx, x, y, color) {
      ctx.fillStyle = color;
      ctx.fillRect(x + 6, y, 7, 7);
      ctx.fillRect(x + 3, y + 7, 12, 12);
      ctx.fillRect(x, y + 19, 8, 5);
      ctx.fillRect(x + 10, y + 17, 8, 5);
      ctx.fillRect(x + 15, y + 22, 5, 3);
    }

    getChapterPortals(chapter) {
      const worlds = (LD.WORLDS || []).filter((w) => w.chapter === chapter);
      return worlds.map((w) => ({
        worldObj: w,
        worldIdx: (LD.WORLDS || []).indexOf(w),
        x: w.mapX,
        y: w.mapY,
        kind: w.kind || 'door',
        horned: w.kind === 'boss',
      }));
    }

    getChapterButtons(chapter) {
      const theme = CHAPTER_THEMES[chapter] || CHAPTER_THEMES[1];
      return { nextBtn: theme.nextBtn, prevBtn: theme.prevBtn };
    }

    renderMapScreen(state) {
      const ctx = this.ctx;
      ctx.imageSmoothingEnabled = false;
      const ch = state.selectedChapter || 1;
      const theme = CHAPTER_THEMES[ch] || CHAPTER_THEMES[1];

      // 1. Official Chapter Background
      ctx.fillStyle = theme.bg;
      ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

      // 2. Official Island Pixel Art (exact 1.5.0 Group 44983 / 44984 / 44985)
      drawImg(ctx, theme.islandKey, theme.islandX, theme.islandY, theme.islandW, theme.islandH);

      // 3. Official LEVEL DEVIL Title Logo
      const titleW = 387;
      const titleH = 46;
      const titleX = Math.round((CANVAS_W - titleW) * 0.5);
      const titleY = 26;
      if (!drawTinted(ctx, 'title_shadows', theme.titleShadow, titleX, titleY + 4, titleW, titleH)) {
        drawPixelText(ctx, 'LEVEL DEVIL', CANVAS_W / 2, 26, 5, theme.titleFill, 'center', theme.titleShadow);
      } else {
        drawTinted(ctx, 'title_fill', theme.titleFill, titleX, titleY, titleW, titleH);
      }
      if (ch === 2) drawImg(ctx, 'title_c2', titleX + titleW + 10, titleY + 6, 71, 29);
      if (ch === 3) drawImg(ctx, 'title_c3', titleX + titleW + 10, titleY + 2, 75, 38);

      // 4. Official Top-Left Golden Bar (Unlock All / All Levels)
      const ub = UI_RECTS.mapUnlock;
      ctx.fillStyle = theme.btnShadow;
      ctx.fillRect(ub.x, ub.y + 3, ub.w, ub.h);
      ctx.fillStyle = theme.btnBg;
      ctx.fillRect(ub.x, ub.y, ub.w, ub.h);
      drawImg(ctx, 'creator_icon', ub.x + 6, ub.y + 3, 26, 26);
      const allOpen = state.unlockAll || LD.WORLDS.every(state.isWorldUnlocked);
      drawPixelText(ctx, allOpen ? 'ALL OPEN' : 'UNLOCK ALL', ub.x + 96, ub.y + 9, 1.8, '#fcf965', 'center', theme.btnShadow);

      // 5. Official Top-Left Red Ribbon Banner (Random / Quick Play)
      const rb = UI_RECTS.mapRandom;
      if (!drawTinted(ctx, 'banner_button', '#d34f2b', rb.x, rb.y, rb.w, rb.h)) {
        ctx.fillStyle = '#d34f2b';
        ctx.fillRect(rb.x, rb.y, rb.w, rb.h);
      }
      drawPixelText(ctx, 'RANDOM', rb.x + 52, rb.y + 15, 1.8, '#fcf965', 'center', '#2c0701');

      // 6. Official Top-Right Settings/Audio Button (Wrench)
      const sr = UI_RECTS.mapSound;
      ctx.fillStyle = theme.btnShadow;
      ctx.fillRect(sr.x, sr.y + 3, sr.w, sr.h);
      ctx.fillStyle = theme.btnBg;
      ctx.fillRect(sr.x, sr.y, sr.w, sr.h);
      drawTinted(ctx, 'settings_icon', state.muted ? '#6d1102' : theme.btnIcon, sr.x + 3, sr.y + 3, 26, 26);
      if (state.muted) {
        ctx.strokeStyle = '#fcf965';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(sr.x + 5, sr.y + 5);
        ctx.lineTo(sr.x + sr.w - 5, sr.y + sr.h - 5);
        ctx.stroke();
      }

      // 7. Official Top-Right 2-Player Versus Button
      const mr = UI_RECTS.mapMode;
      ctx.fillStyle = theme.btnShadow;
      ctx.fillRect(mr.x, mr.y + 3, mr.w, mr.h);
      ctx.fillStyle = theme.btnBg;
      ctx.fillRect(mr.x, mr.y, mr.w, mr.h);
      drawImg(ctx, 'two_player_icon', mr.x + 2, mr.y + 2, 28, 28);

      // 8. Official Level Name Signboard at top-center of Ch 1 island
      const selW = LD.WORLDS[state.selectedWorldIdx];
      if (ch === 1) {
        drawImg(ctx, 'nameplate_c1', 257, 140, 150, 38);
        if (selW && selW.chapter === 1) {
          drawPixelText(ctx, selW.name, 332, 152, 2.0, '#6d1102', 'center');
        }
      } else if (selW && selW.chapter === ch) {
        drawPixelText(ctx, selW.name, CANVAS_W / 2, 86, 2.0, '#fcf965', 'center', theme.titleShadow);
      }

      // 9. Official Tombstone + Death Counter
      drawTinted(ctx, 'tombstone_ground', theme.portalFloor, theme.tombX, theme.tombY + 4, 48, 42);
      drawImg(ctx, 'tombstone_body', theme.tombX, theme.tombY, 48, 42);
      drawPixelText(ctx, String(state.totalDeaths || 0), theme.tombX + 24, theme.tombY + 46, 2.4, '#53627a', 'center');

      // 10. Official Chapter Warp Buttons (Purple/Orange/Brown arrow buttons)
      const drawChapBtn = (btn, flipArrow) => {
        if (!btn) return;
        drawTinted(ctx, 'chapter_btn_ground', btn.ground, btn.x, btn.y + 3, btn.w, btn.h);
        drawTinted(ctx, 'chapter_btn_fill', btn.fill, btn.x, btn.y, btn.w, btn.h);
        drawTinted(ctx, 'chapter_btn_outline', btn.outline, btn.x, btn.y, btn.w, btn.h);
        drawTinted(ctx, 'chapter_btn_arrow', btn.arrow, btn.x, btn.y, btn.w, btn.h, flipArrow);
      };
      drawChapBtn(theme.nextBtn, true);
      drawChapBtn(theme.prevBtn, false);

      // 11. All Portals, Boss Doors, and Secret Warp Holes on this chapter
      const nodes = this.getChapterPortals(ch);
      nodes.forEach((node) => {
        const w = node.worldObj;
        const startIdx = w.startIdx;
        let completedCount = 0;
        for (let s = 0; s < w.stages; s++) {
          if (state.completed.includes(startIdx + s)) completedCount++;
        }
        const unlocked = state.isWorldUnlocked(w);
        const allDone = completedCount >= w.stages;
        const selected = state.selectedWorldIdx === node.worldIdx;

        if (node.kind === 'keydoor' && !unlocked) {
          return;
        }

        if (node.kind === 'warp') {
          drawTinted(ctx, 'warp_base', theme.portalFloor, node.x, node.y, 60, 34);
          drawTinted(ctx, selected ? 'warp_selected' : 'warp_hole', selected ? '#fcf965' : theme.warpHole, node.x + 10, node.y + 8, 40, 18);
          if (selected) {
            const bob = Math.round(Math.sin(this.time * 7) * 3);
            drawTinted(ctx, 'select_arrow', '#fcf965', node.x + 21, node.y - 16 + bob, 18, 12);
          }
          return;
        }

        if (node.kind === 'boss') {
          const bKey = ch === 2 ? 'boss_c2' : ch === 3 ? 'boss_c3' : 'boss_c1';
          const bw = ch === 3 ? 76 : 68;
          const bh = ch === 3 ? 88 : 68;
          const bx = node.x - Math.round(bw * 0.5);
          const by = node.y - Math.round(bh * 0.5);
          const fillCol = selected ? theme.doorNext : allDone ? w.bg : unlocked ? theme.doorUnlocked : theme.doorLocked;
          const borderCol = selected ? theme.doorSelected : unlocked ? w.wall : theme.doorLocked;
          drawTinted(ctx, `${bKey}_fill`, fillCol, bx, by, bw, bh);
          drawTinted(ctx, `${bKey}_border`, borderCol, bx, by, bw, bh);
          if (selected) {
            const bob = Math.round(Math.sin(this.time * 7) * 3);
            drawTinted(ctx, 'select_arrow', '#fcf965', node.x - 9, by - 16 + bob, 18, 12);
            drawPixelText(ctx, 'PRESS SPACE', node.x, by + bh + 6, 1.6, '#fcf965', 'center', theme.titleShadow);
          }
          return;
        }

        // Standard portal door (36x36 at exact (x, y), floor 48x12 at (x-4, y+30))
        const fillCol = selected ? theme.doorNext : allDone ? w.bg : unlocked ? theme.doorUnlocked : theme.doorLocked;
        const borderCol = selected ? theme.doorSelected : allDone ? w.wall : unlocked ? theme.doorSelected : theme.doorLocked;
        drawTinted(ctx, 'portal_floor', theme.portalFloor, node.x - 4, node.y + 30, 48, 12);
        drawTinted(ctx, 'portal_fill', fillCol, node.x, node.y, 36, 36);
        drawTinted(ctx, 'portal_border', borderCol, node.x, node.y, 36, 36);

        if (selected) {
          const bob = Math.round(Math.sin(this.time * 7) * 3);
          drawTinted(ctx, 'select_arrow', '#fcf965', node.x + 9, node.y - 18 + bob, 18, 12);
          drawPixelText(ctx, 'PRESS', node.x + 18, node.y + 42, 1.5, '#fcf965', 'center', theme.portalFloor);
          drawPixelText(ctx, 'SPACE', node.x + 18, node.y + 56, 1.5, '#fcf965', 'center', theme.portalFloor);
        }
      });
    }

    drawIslandPoly(ctx, pts, depth) {
      ctx.fillStyle = '#c57d16';
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y + depth) : ctx.lineTo(x, y + depth)));
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = '#feaa31';
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.closePath();
      ctx.fill();
    }

    drawMapButton(ctx, rect, label) {
      ctx.fillStyle = '#8f530a';
      ctx.fillRect(rect.x, rect.y + rect.h - 2, rect.w, 4);
      ctx.fillStyle = '#c57d16';
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      drawPixelText(ctx, label, rect.x + rect.w / 2, rect.y + 5, 1.7, '#fcf965', 'center');
    }

    drawMapDoor(ctx, node, unlocked, allDone, selected, completedCount, totalStages = 5) {
      const w = node.horned ? 26 : 20;
      const h = node.horned ? 28 : 22;
      const x = Math.round(node.x - w / 2);
      const y = Math.round(node.y - h / 2);

      if (node.horned) {
        ctx.fillStyle = '#a16510';
        ctx.fillRect(x + 2, y - 6, 4, 6);
        ctx.fillRect(x + 4, y - 9, 3, 3);
        ctx.fillRect(x + w - 6, y - 6, 4, 6);
        ctx.fillRect(x + w - 7, y - 9, 3, 3);
      }

      ctx.fillStyle = selected ? '#d34f2a' : '#8f530a';
      ctx.fillRect(x + 2, y, w - 4, h);
      ctx.fillRect(x, y + 4, w, h - 4);

      let fill = '#a16510';
      if (selected) fill = '#fcf965';
      else if (allDone) fill = '#f7d560';
      else if (unlocked) fill = '#d49022';

      ctx.fillStyle = fill;
      ctx.fillRect(x + 4, y + 3, w - 8, h - 5);
      ctx.fillRect(x + 2, y + 6, w - 4, h - 8);

      const dotCount = Math.min(8, totalStages);
      const dotY = y + h + 3;
      const startX = node.x - (dotCount * 5) / 2;
      for (let i = 0; i < dotCount; i++) {
        ctx.fillStyle = i < completedCount ? '#2c0500' : '#c57d16';
        ctx.fillRect(Math.round(startX + i * 5), dotY, 3, 3);
      }

      if (selected) {
        const bob = Math.round(Math.sin(this.time * 7) * 2.5);
        const ay = y - (node.horned ? 18 : 13) + bob;
        ctx.fillStyle = '#fcf965';
        ctx.fillRect(node.x - 5, ay, 10, 3);
        ctx.fillRect(node.x - 3, ay + 3, 6, 3);
        ctx.fillRect(node.x - 1, ay + 6, 2, 2);
      }
    }

    // ==================== 3. IN-GAME SCREEN (528x336 centered in 854x480) ====================
    renderGame(engine, paused, muted, versusScore) {
      const ctx = this.ctx;
      const def = engine.levelDef;
      const bgColor = (def && def.bg) || '#f7c64f';
      const wallColor = (def && def.wall) || '#cc8407';

      this.beginGameViewport(ctx, wallColor);
      ctx.save();
      ctx.imageSmoothingEnabled = false;

      if (engine.shakeTime > 0) {
        const mag = engine.shakeIntensity * (engine.shakeTime / 0.25) * 2.5;
        ctx.translate(Math.round((Math.random() * 2 - 1) * mag), Math.round((Math.random() * 2 - 1) * mag));
      }

      // Sky background
      ctx.fillStyle = bgColor;
      ctx.fillRect(-8, -8, LD.WIDTH + 16, LD.HEIGHT + 16);

      // Camera offset for multi-screen levels
      ctx.translate(-Math.round(engine.camX || 0), -Math.round(engine.camY || 0));

      // The engine replaces its object array on load/reset. Sort only the draw
      // list, never the original array used for physics and trigger dispatch.
      if (this.drawSource !== engine.objects) {
        this.drawSource = engine.objects;
        this.drawList = [...engine.objects, TILE_LAYER].sort((a, b) =>
          a.zPos - b.zPos || layerOrder(a) - layerOrder(b));
      }
      for (const o of this.drawList) {
        if (o === TILE_LAYER) {
          ctx.fillStyle = wallColor;
          for (const r of engine.groundRects) {
            ctx.fillRect(r.x, r.y, r.w + 0.5, r.h + 0.5);
          }
          continue;
        }
        if (!o.visible || o.followHero?.player.disguise === o) continue;
        if (o.alpha !== undefined) ctx.globalAlpha = o.alpha;
        const objColor = o.tint || wallColor;
        const ocx = o.x + o.w * 0.5;
        const ocy = o.y + o.h * 0.5;
        const rotRad = ((o.rot || 0) * Math.PI) / 180 + (o.visualAngle || 0);

        if (o.labelText) {
          drawPixelText(ctx, o.labelText, ocx, o.y, 1.6, objColor, 'center');
        } else if (o.sprite === 'ground' || o.sprite === 'ending_floor_tile') {
          ctx.fillStyle = objColor;
          if (rotRad) {
            ctx.save();
            ctx.translate(ocx, ocy);
            ctx.rotate(rotRad);
            ctx.fillRect(-o.w / 2, -o.h / 2, o.w, o.h);
            ctx.restore();
          } else {
            // Half-pixel overlap prevents seams between adjacent tiles.
            ctx.fillRect(Math.round(o.x), Math.round(o.y), Math.round(o.w) + 0.5, Math.round(o.h) + 0.5);
          }
        } else if (o.sprite === 'hero_idle') {
          // The goal can look like a hero, even when its collider is a door.
          ctx.save();
          ctx.translate(Math.round(ocx), Math.round(ocy));
          ctx.rotate(rotRad);
          ctx.scale(o.w / 16, o.h / 16);
          ctx.translate(0, 8);
          drawHeroFrame(ctx, HERO_SPRITES.idle, o.tint || '#000000', false);
          ctx.restore();
        } else if (o.sprite === 'door' || o.sprite === 'portal_2_door' || o.sprite === 'portal_3_door' || o.sprite === 'portal_escape') {
          const closeProg =
            engine.winDoor === o
              ? Math.max(0, Math.min(1, 1 - engine.winTimer / 0.52))
              : 0;
          this.drawDoor(ctx, o, wallColor, closeProg);
        } else if (o.sprite === 'button') {
          this.drawButton(ctx, o, objColor);
        } else if (o.sprite === 'spring') {
          this.drawSpring(ctx, o, objColor);
        } else if (o.sprite === 'key') {
          this.drawKey(ctx, o, objColor);
        } else if (o.sprite === 'coin') {
          this.drawCoin(ctx, o, objColor);
        } else if (o.sprite === 'sawblade' || o.sprite === 'sawblade_2') {
          this.drawSaw(ctx, o, objColor);
        } else if (o.sprite === 'warp') {
          const warpKey = Math.floor(this.time * 4) % 2 === 0 ? 'warp' : 'warp_1';
          if (!drawSpriteCentered(ctx, warpKey, objColor, ocx, ocy, o.w, o.h, rotRad)) {
            ctx.strokeStyle = objColor;
            ctx.lineWidth = 1.5;
            ctx.strokeRect(Math.round(o.x + 1), Math.round(o.y + 1), Math.round(o.w - 2), Math.round(o.h - 2));
          }
        } else if (o.sprite === 'ball' || o.sprite === 'ball_128') {
          if (!drawSpriteCentered(ctx, o.sprite, objColor, ocx, ocy, o.w, o.h, rotRad)) {
            ctx.fillStyle = objColor;
            ctx.beginPath();
            ctx.arc(ocx, ocy, Math.min(o.w, o.h) * 0.48, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (o.sprite === 'bomb') {
          if (!drawSpriteCentered(ctx, 'bomb', objColor, ocx, ocy, o.w, o.h, rotRad)) {
            ctx.fillStyle = objColor;
            ctx.beginPath();
            ctx.arc(ocx, ocy, Math.min(o.w, o.h) * 0.4, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (o.sprite === 'blackhole') {
          if (!drawSpriteCentered(ctx, 'blackhole', objColor, ocx, ocy, o.w, o.h, rotRad, o.flip)) {
            ctx.fillStyle = objColor;
            ctx.beginPath();
            ctx.arc(ocx, ocy, Math.min(o.w, o.h) * 0.48, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (o.sprite === 'onewayplatform') {
          if (!drawSpriteCentered(ctx, 'onewayplatform', objColor, ocx, ocy, o.w, o.h, rotRad)) {
            ctx.fillStyle = objColor;
            ctx.fillRect(Math.round(o.x), Math.round(o.y), Math.round(o.w), Math.max(4, Math.round(o.h * 0.25)));
          }
        } else if (o.sprite === 'bullet') {
          if (!drawSpriteCentered(ctx, 'bullet', objColor, ocx, ocy, o.w, o.h, rotRad)) {
            ctx.fillStyle = objColor;
            ctx.fillRect(Math.round(o.x + 2), Math.round(o.y + 4), Math.max(4, Math.round(o.w - 4)), Math.max(4, Math.round(o.h - 8)));
          }
        } else if (o.sprite === 'enemy') {
          if (!drawSpriteCentered(ctx, 'enemy', objColor, ocx, ocy, o.w, o.h, rotRad)) {
            ctx.fillStyle = objColor;
            ctx.fillRect(Math.round(o.x + 2), Math.round(o.y + 2), Math.round(o.w - 4), Math.round(o.h - 4));
          }
        } else if (o.sprite === 'launcher') {
          if (!drawSpriteCentered(ctx, 'launcher', objColor, ocx, ocy, o.w, o.h, rotRad)) {
            ctx.fillStyle = objColor;
            ctx.fillRect(Math.round(o.x), Math.round(o.y), Math.round(o.w), Math.round(o.h));
          }
        } else if (o.sprite === 'revolve_anchor' || o.sprite === 'revolve_follower') {
          if (!drawSpriteCentered(ctx, o.sprite, objColor, ocx, ocy, o.w, o.h, rotRad)) {
            ctx.fillStyle = objColor;
            ctx.fillRect(Math.round(o.x), Math.round(o.y), Math.round(o.w), Math.round(o.h));
          }
        } else if (o.sprite === '2p-trophy') {
          ctx.fillStyle = '#fcf965';
          ctx.fillRect(o.x, o.y, 16, 7);
          ctx.fillRect(o.x + 3, o.y + 7, 10, 3);
          ctx.fillRect(o.x + 6, o.y + 10, 4, 4);
          ctx.fillRect(o.x + 2, o.y + 14, 12, 2);
        } else if (o.sprite === 'boss_eyes' || o.sprite === 'boss_eyes_laugh') {
          if (!drawSpriteCentered(ctx, o.sprite, null, ocx, ocy, o.w, o.h, rotRad)) {
            ctx.fillStyle = '#770000';
            ctx.fillRect(Math.round(o.x + 2), Math.round(o.y + 2), Math.round(o.w * 0.35), Math.round(o.h * 0.6));
            ctx.fillRect(Math.round(o.x + o.w * 0.55), Math.round(o.y + 2), Math.round(o.w * 0.35), Math.round(o.h * 0.6));
          }
        } else if (o.collisionEffect === 'pushable' || String(o.sprite).startsWith('cloud')) {
          ctx.fillStyle = String(o.sprite).startsWith('cloud') ? '#ffffff' : objColor;
          ctx.fillRect(Math.round(o.x), Math.round(o.y), Math.round(o.w), Math.round(o.h));
          if (o.collisionEffect === 'pushable') {
            ctx.strokeStyle = '#fcf965';
            ctx.lineWidth = 1;
            ctx.strokeRect(Math.round(o.x + 1), Math.round(o.y + 1), Math.round(o.w - 2), Math.round(o.h - 2));
          }
        } else if (o.sprite === 'spike' || o.sprite === 'spike_single') {
          this.drawSpike(ctx, o, objColor);
        }
        if (o.isKeyCounter) {
          drawPixelText(ctx, String(engine.keysCollected), ocx, o.y, 2, '#fcf965', 'center', wallColor);
        }
        ctx.globalAlpha = 1;
      }

      // Spawn-in converging particles
      for (const sp of engine.spawnParticlesList) {
        const t = Math.min(1, sp.elapsed / sp.duration);
        const px = sp.startX + (sp.targetX - sp.startX) * t;
        const py = sp.startY + (sp.targetY - sp.startY) * t;
        ctx.fillStyle = sp.color;
        ctx.fillRect(Math.round(px - 1), Math.round(py - 1), 2, 2);
      }

      // Players (and official warp burst/converge particles)
      for (const p of engine.players) {
        if (p.warpAnim) {
          ctx.fillStyle = p.color || '#000000';
          for (const pt of p.warpAnim.particles) {
            ctx.fillRect(Math.round(pt.x - 1), Math.round(pt.y - 1), 2, 2);
          }
          continue;
        }
        if (p.dead || !p.enabled) continue;
        if (p.disguise?.visible) {
          this.drawDisguise(ctx, p.disguise, wallColor);
        } else if (p.alpha > 0) {
          this.drawPlayer(ctx, p);
        }
        if (engine.twoPlayer && !engine.isPodium && p.alpha > 0) {
          const isOnline = engine.onlineLocalSlot === 0 || engine.onlineLocalSlot === 1;
          const isSelf = isOnline && p.id === engine.onlineLocalSlot;
          const label = p.id === 0 ? 'P1' : 'P2';
          const lx = Math.round(p.x + p.w * 0.5);
          const ly = Math.round(p.y - (isSelf ? 15 : 10));
          drawPixelText(ctx, label, lx, ly, 1, isSelf ? '#fcf965' : '#ffffff', 'center', '#2c0500');
          if (isSelf) {
            ctx.fillStyle = '#2c0500';
            ctx.fillRect(lx - 3, ly + 8, 6, 2);
            ctx.fillStyle = '#fcf965';
            ctx.fillRect(lx - 2, ly + 7, 4, 2);
            ctx.fillRect(lx - 1, ly + 9, 2, 1);
          }
        }
      }

      // Particles
      for (const pt of engine.particles) {
        ctx.fillStyle = pt.color;
        ctx.fillRect(Math.round(pt.x), Math.round(pt.y), pt.size, pt.size);
      }

      ctx.restore();

      // In-game HUD (Pause, Exit, 1P Stage Squares OR 2P Versus Score!)
      if (engine.isPodium) this.drawVersusResult(ctx, versusScore);
      else this.drawInGameHUD(ctx, def, engine, versusScore);

      if (!engine.twoPlayer && !paused && engine.elapsed < 4 && !engine.roundEnded) {
        const p = engine.player;
        const guide = p?.soko ? 'WASD / ARROWS' :
          p?.controller?.zeroGrav ? 'LEFT RIGHT: TURN  UP: THRUST' : '';
        if (guide) drawPixelText(ctx, guide, LD.WIDTH / 2, 27, 1.4, '#fcf965', 'center', '#2c0500');
      }

      // 2-Player Versus 3-2-1-GO Countdown Overlay
      if (engine.twoPlayer && (engine.countdownActive || (engine.countdownStep === 3 && engine.countdownTimer > 0))) {
        const labels = ['3', '2', '1', 'GO!'];
        const txt = labels[Math.min(3, engine.countdownStep)] || 'GO!';
        drawPixelText(ctx, txt, LD.WIDTH / 2, 128, 7, '#fcf965', 'center', '#2c0500');
        const isOnline = engine.onlineLocalSlot === 0 || engine.onlineLocalSlot === 1;
        if (isOnline) {
          const myLabel = engine.onlineLocalSlot === 0 ? 'YOU: P1' : 'YOU: P2';
          drawPixelText(ctx, myLabel, LD.WIDTH / 2, 232, 2, '#fcf965', 'center', '#2c0500');
          drawPixelText(ctx, 'WASD / ARROWS', LD.WIDTH / 2, 256, 1.5, '#fcf965', 'center', '#2c0500');
        } else if (versusScore && versusScore.p1 === 0 && versusScore.p2 === 0) {
          drawPixelText(ctx, 'P1: WASD', 110, 260, 2, '#fcf965', 'center', '#2c0500');
          drawPixelText(ctx, 'P2: ARROWS', LD.WIDTH - 110, 260, 2, '#fcf965', 'center', '#2c0500');
        }
      }

      // 1-Player Death Retry prompt (exact ActorEvents_781 "PRESS ANY KEY")
      if (!engine.twoPlayer && engine.awaitingRetry) {
        const blink = Math.floor(this.time * 3) % 2 === 0;
        if (blink) {
          drawPixelText(ctx, 'PRESS ANY KEY', LD.WIDTH / 2, 62, 2.2, '#6d1100', 'center');
        }
      }

      if (paused) {
        this.drawPauseOverlay(ctx, muted);
      }
      this.endGameViewport(ctx);
    }

    // Iconic Level Devil Top & Bottom Shutter Curtain Wipe (full 854x480)
    renderCurtain(closedRatio) {
      if (closedRatio <= 0.001) return;
      const ctx = this.ctx;
      const halfH = Math.ceil((CANVAS_H / 2) * Math.min(1, closedRatio));
      ctx.fillStyle = '#2c0500';
      ctx.fillRect(0, 0, CANVAS_W, halfH);
      ctx.fillRect(0, CANVAS_H - halfH, CANVAS_W, halfH);
      ctx.fillStyle = '#6d1100';
      ctx.fillRect(0, Math.max(0, halfH - 5), CANVAS_W, 5);
      ctx.fillRect(0, CANVAS_H - halfH, CANVAS_W, 5);
    }

    drawInGameHUD(ctx, def, engine, versusScore) {
      const pr = UI_RECTS.hudPause;
      ctx.fillStyle = '#2c0500';
      ctx.fillRect(pr.x + 2, pr.y + pr.h - 2, 7, 3);
      ctx.fillRect(pr.x + 15, pr.y + pr.h - 2, 7, 3);
      ctx.fillStyle = '#6d1100';
      ctx.fillRect(pr.x + 2, pr.y, 7, pr.h - 2);
      ctx.fillRect(pr.x + 15, pr.y, 7, pr.h - 2);

      const er = UI_RECTS.hudExit;
      ctx.fillStyle = '#2c0500';
      ctx.fillRect(er.x, er.y + er.h - 2, er.w, 3);
      ctx.fillStyle = '#6d1100';
      ctx.fillRect(er.x, er.y, er.w, er.h - 2);

      ctx.fillStyle = '#fcf965';
      ctx.fillRect(er.x + 8, er.y + 4, 12, 2);
      ctx.fillRect(er.x + 18, er.y + 4, 2, 14);
      ctx.fillRect(er.x + 8, er.y + 16, 12, 2);
      ctx.fillRect(er.x + 8, er.y + 4, 2, 4);
      ctx.fillRect(er.x + 8, er.y + 14, 2, 4);
      ctx.fillRect(er.x + 4, er.y + 10, 9, 2);
      ctx.fillRect(er.x + 6, er.y + 8, 2, 6);

      if (engine.twoPlayer && versusScore) {
        // 2-Player Versus Score HUD (exact score_2p layout: 5 P1 squares vs 5 P2 squares!)
        const size = 9;
        const gap = 3;
        const y = 8;
        const p1Start = LD.WIDTH / 2 - 18 - (5 * size + 4 * gap);
        const p2Start = LD.WIDTH / 2 + 18;

        drawPixelText(ctx, 'P1', p1Start - 8, y + 1, 1.4, '#fcf965', 'right', '#2c0500');
        for (let i = 0; i < 5; i++) {
          const sx = p1Start + i * (size + gap);
          if (i < versusScore.p1) {
            ctx.fillStyle = '#fcf965';
            ctx.fillRect(sx, y, size, size);
            ctx.strokeStyle = '#2c0500';
            ctx.lineWidth = 1.5;
            ctx.strokeRect(sx + 0.75, y + 0.75, size - 1.5, size - 1.5);
          } else {
            ctx.fillStyle = '#6d1100';
            ctx.fillRect(sx, y, size, size);
            ctx.strokeStyle = '#2c0500';
            ctx.lineWidth = 1.5;
            ctx.strokeRect(sx + 0.75, y + 0.75, size - 1.5, size - 1.5);
          }
        }

        drawPixelText(ctx, 'VS', LD.WIDTH / 2, y + 1, 1.4, '#fcf965', 'center', '#2c0500');

        for (let i = 0; i < 5; i++) {
          const sx = p2Start + i * (size + gap);
          if (i < versusScore.p2) {
            ctx.fillStyle = '#fcf965';
            ctx.fillRect(sx, y, size, size);
            ctx.strokeStyle = '#2c0500';
            ctx.lineWidth = 1.5;
            ctx.strokeRect(sx + 0.75, y + 0.75, size - 1.5, size - 1.5);
          } else {
            ctx.fillStyle = '#6d1100';
            ctx.fillRect(sx, y, size, size);
            ctx.strokeStyle = '#2c0500';
            ctx.lineWidth = 1.5;
            ctx.strokeRect(sx + 0.75, y + 0.75, size - 1.5, size - 1.5);
          }
        }
        drawPixelText(ctx, 'P2', p2Start + 5 * size + 4 * gap + 8, y + 1, 1.4, '#fcf965', 'left', '#2c0500');
        return;
      }

      if (def) {
        const wObj = (LD.WORLDS || []).find((w) => w.id === def.world);
        const totalStages = (wObj && wObj.stages) || 5;
        const stage = def.stage;
        const size = 9;
        const gap = 3;
        const totalW = totalStages * size + (totalStages - 1) * gap;
        const startX = Math.round((LD.WIDTH - totalW) / 2);
        const y = 7;

        for (let i = 0; i < totalStages; i++) {
          const sx = startX + i * (size + gap);
          if (i < stage) {
            ctx.fillStyle = '#000000';
            ctx.fillRect(sx, y, size, size);
          } else {
            ctx.strokeStyle = '#000000';
            ctx.lineWidth = 1.5;
            ctx.strokeRect(sx + 0.75, y + 0.75, size - 1.5, size - 1.5);
          }
        }
      }
    }

    drawPauseOverlay(ctx, muted) {
      ctx.fillStyle = 'rgba(44, 5, 0, 0.72)';
      ctx.fillRect(0, 0, LD.WIDTH, LD.HEIGHT);

      ctx.fillStyle = '#2c0500';
      ctx.fillRect(160, 78, 208, 190);
      ctx.fillStyle = '#ffab33';
      ctx.fillRect(164, 82, 200, 182);

      drawPixelText(ctx, 'PAUSED', LD.WIDTH / 2, 94, 2.8, '#6d1100', 'center');

      this.drawOverlayBtn(ctx, UI_RECTS.pauseResume, 'RESUME');
      this.drawOverlayBtn(ctx, UI_RECTS.pauseRestart, 'RESTART');
      this.drawOverlayBtn(ctx, UI_RECTS.pauseSound, muted ? 'SOUND: OFF' : 'SOUND: ON');
      this.drawOverlayBtn(ctx, UI_RECTS.pauseMap, 'LEVEL SELECT');
    }

    drawOverlayBtn(ctx, rect, label) {
      ctx.fillStyle = '#2c0500';
      ctx.fillRect(rect.x, rect.y + rect.h - 2, rect.w, 3);
      ctx.fillStyle = '#6d1100';
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h - 2);
      drawPixelText(ctx, label, rect.x + rect.w / 2, rect.y + 7, 1.8, '#fcf965', 'center');
    }

    renderVictoryScreen(totalDeaths, timeText) {
      const ctx = this.ctx;
      this.beginGameViewport(ctx, '#6d1100');
      ctx.fillStyle = '#6d1100';
      ctx.fillRect(0, 0, LD.WIDTH, 118);
      ctx.fillStyle = '#ffab33';
      ctx.fillRect(0, 114, LD.WIDTH, LD.HEIGHT - 114);

      ctx.fillStyle = '#ffab33';
      for (let x = 0; x < LD.WIDTH; x += 4) {
        const h = Math.round(10 + Math.sin(x * 0.1 + this.time * 4) * 5);
        ctx.fillRect(x, 116 - h, 4, h + 4);
      }

      drawPixelText(ctx, 'YOU WIN!', LD.WIDTH / 2, 32, 5, '#fcf965', 'center', '#2c0500');
      drawPixelText(ctx, `DEATHS: ${totalDeaths}`, LD.WIDTH / 2, 148, 2.5, '#6d1100', 'center');
      drawPixelText(ctx, `TIME: ${timeText}`, LD.WIDTH / 2, 182, 2.5, '#6d1100', 'center');

      this.drawOverlayBtn(ctx, UI_RECTS.victoryReplay, 'PLAY AGAIN');
      this.drawOverlayBtn(ctx, UI_RECTS.victoryMap, 'MAP');
      this.endGameViewport(ctx);
    }

    drawVersusResult(ctx, score) {
      const winner = score.p1 >= score.p2 ? 'PLAYER 1 WINS!' : 'PLAYER 2 WINS!';
      drawPixelText(ctx, winner, LD.WIDTH / 2, 24, 3.5, '#fcf965', 'center', '#2c0500');
      drawPixelText(ctx, `${score.p1} - ${score.p2}`, LD.WIDTH / 2, 64, 2.5, '#fcf965', 'center', '#2c0500');
      drawPixelText(ctx, 'PRESS ANY KEY TO FIGHT AGAIN', LD.WIDTH / 2, 208, 1.7, '#fcf965', 'center');
      this.drawOverlayBtn(ctx, UI_RECTS.victoryReplay, 'FIGHT AGAIN');
      this.drawOverlayBtn(ctx, UI_RECTS.victoryMap, 'MENU');
    }

    // ==================== ENTITY RENDERERS ====================
    drawDisguise(ctx, o, wallColor) {
      // Render on the actor layer so the floor cannot cover the moving sprite.
      ctx.save();
      if (o.sprite === 'spike') this.drawSpike(ctx, o, wallColor);
      else if (o.sprite === 'button') this.drawButton(ctx, o, wallColor);
      else this.drawDoor(ctx, o, wallColor);

      // Mark the controllable object, not the stationary hero-shaped goal.
      const x = Math.round(o.x + o.w / 2);
      const y = Math.round(o.y + (o.sprite === 'door' ? -10 : 1));
      ctx.fillStyle = '#2c0500';
      ctx.fillRect(x - 5, y - 1, 10, 4);
      ctx.fillRect(x - 3, y + 3, 6, 2);
      ctx.fillRect(x - 1, y + 5, 2, 1);
      ctx.fillStyle = '#fcf965';
      ctx.fillRect(x - 4, y, 8, 2);
      ctx.fillRect(x - 2, y + 2, 4, 2);
      ctx.restore();
    }

    drawSpike(ctx, o, wallColor) {
      const spKey = o.sprite === 'spike_single' ? 'spike_single' : 'spike';
      const angle = ((o.rot || 0) * Math.PI) / 180 + (o.visualAngle || 0);
      if (drawSpriteCentered(ctx, spKey, wallColor, o.x + o.w * 0.5, o.y + o.h * 0.5, o.w, o.h, angle)) {
        return;
      }
      const x = Math.round(o.x);
      const y = Math.round(o.y);
      const w = Math.round(o.w);
      const h = Math.round(o.h);

      ctx.save();
      ctx.translate(x + w / 2, y + h / 2);
      if (angle) ctx.rotate(angle);

      ctx.fillStyle = wallColor;
      const baseY = h / 2;
      const tipY = h / 2 - 5;
      const count = Math.max(1, Math.round(w / 5.33));
      const step = w / count;
      for (let i = 0; i < count; i++) {
        const sx = -w / 2 + i * step;
        ctx.beginPath();
        ctx.moveTo(sx, baseY);
        ctx.lineTo(sx + step / 2, tipY);
        ctx.lineTo(sx + step, baseY);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    drawButton(ctx, o, wallColor) {
      const spKey = o.buttonPressed ? 'button_pressed' : 'button';
      const angle = ((o.rot || 0) * Math.PI) / 180 + (o.visualAngle || 0);
      if (drawSpriteCentered(ctx, spKey, wallColor || '#cc8407', o.x + o.w * 0.5, o.y + o.h * 0.5, o.w, o.h, angle)) {
        return;
      }
      const x = Math.round(o.x);
      const y = Math.round(o.y);
      const w = Math.round(o.w);
      const h = Math.round(o.h);
      ctx.save();
      ctx.translate(x + w / 2, y + h / 2);
      if (angle) ctx.rotate(angle);
      ctx.fillStyle = wallColor || '#cc8407';
      const capH = o.buttonPressed ? 2 : 6;
      ctx.fillRect(-w / 2 + 3, h / 2 - capH, w - 6, capH);
      ctx.restore();
    }

    drawSaw(ctx, o, wallColor) {
      const cx = o.x + o.w * 0.5;
      const cy = o.y + o.h * 0.5;
      const spKey = o.sprite === 'sawblade_2' ? 'sawblade_2' : 'sawblade';
      const angle = ((o.rot || 0) * Math.PI) / 180 + (o.visualAngle || 0);
      if (drawSpriteCentered(ctx, spKey, wallColor, cx, cy, o.w, o.h, angle)) {
        return;
      }
      const r = Math.max(2, Math.min(o.w, o.h) * 0.5);
      ctx.save();
      ctx.translate(Math.round(cx), Math.round(cy));
      ctx.rotate(angle);
      ctx.fillStyle = wallColor;
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    drawCoin(ctx, o, wallColor) {
      const cx = o.x + o.w * 0.5;
      const cy = o.y + o.h * 0.5;
      if (drawSpriteCentered(ctx, 'coin', wallColor || '#cc8407', cx, cy, o.w, o.h, 0)) {
        return;
      }
      ctx.fillStyle = wallColor || '#cc8407';
      ctx.beginPath();
      ctx.arc(Math.round(cx), Math.round(cy), 3, 0, Math.PI * 2);
      ctx.fill();
    }

    drawSpring(ctx, o, wallColor) {
      const spKey = o.springAnimTimer > 0 ? 'spring_extended' : 'spring';
      const angle = ((o.rot || 0) * Math.PI) / 180 + (o.visualAngle || 0);
      if (drawSpriteCentered(ctx, spKey, wallColor || '#cc8407', o.x + o.w * 0.5, o.y + o.h * 0.5, o.w, o.h, angle)) {
        return;
      }
      const ext = o.springAnimTimer > 0 ? 4 : 0;
      const x = Math.round(o.x);
      const y = Math.round(o.y + o.h - 5 - ext);
      const w = Math.round(o.w);
      ctx.fillStyle = wallColor || '#6d1100';
      ctx.fillRect(x, y, w, 2);
      ctx.fillRect(x + 6, y + 2, 4, 3 + ext);
    }

    drawKey(ctx, o, wallColor) {
      const cx = o.x + o.w * 0.5;
      const cy = o.y + o.h * 0.5 + Math.sin(this.time * 4) * 1.5;
      if (drawSpriteCentered(ctx, 'key', wallColor || '#ffffff', cx, cy, o.w, o.h, 0)) {
        return;
      }
      ctx.fillStyle = wallColor || '#fcf965';
      ctx.fillRect(Math.round(cx - 4), Math.round(cy - 3), 8, 5);
      ctx.fillRect(Math.round(cx - 1), Math.round(cy + 2), 2, 5);
    }

    drawDoor(ctx, o, wallColor, closeProg = 0) {
      ctx.save();
      ctx.translate(o.x + o.w / 2, o.y + o.h / 2);
      ctx.rotate((o.rot || 0) * Math.PI / 180 + (o.visualAngle || 0));
      ctx.scale(o.w / 16, o.h / 16);
      const x = -8, y = -10;
      const w = 16;
      const h = 18;

      ctx.fillStyle = wallColor;
      ctx.fillRect(x + 2, y, w - 4, h);
      ctx.fillRect(x, y + 2, w, h - 2);

      ctx.fillStyle = '#c8c8c8';
      ctx.fillRect(x + 3, y + 2, w - 6, h - 2);
      ctx.fillRect(x + 2, y + 4, w - 4, h - 4);

      // Door Level_Complete closing shutter animation (ActorEvents_598)
      if (closeProg > 0.02) {
        const shutH = Math.round((h - 2) * Math.min(1, closeProg * 1.25));
        ctx.fillStyle = wallColor;
        ctx.fillRect(x + 2, y + 2, w - 4, shutH);
      }
      ctx.restore();
    }

    // Exact pixel-for-pixel official Level Devil Hero model (from hero.texturec)
    drawPlayer(ctx, p) {
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, p.alpha ?? 1));
      if (p.controller?.zeroGrav) {
        ctx.save();
        ctx.translate(p.x + p.w / 2, p.y + p.h / 2);
        ctx.rotate(p.controller.zeroGrav.angle);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.moveTo(13, 0);
        ctx.lineTo(8, -3);
        ctx.lineTo(8, 3);
        ctx.fill();
        ctx.restore();
      }
      const cx = Math.round(p.x + p.w * 0.5);
      const bottomY = Math.round(p.y + p.h);
      ctx.translate(cx, bottomY);
      if (p.gravityDir < 0 && !p.lockSpriteRotation) {
        ctx.translate(0, -p.h);
        ctx.scale(1, -1);
      }
      if ((p.scaleX && p.scaleX !== 1) || (p.scaleY && p.scaleY !== 1)) {
        ctx.scale(p.scaleX || 1, p.scaleY || 1);
      }

      let rows = HERO_SPRITES.idle;
      if (!p.grounded && !p.forceRunAnim) {
        rows = HERO_SPRITES.jump;
      } else if (p.forceRunAnim || Math.abs(p.vx) > 6) {
        const frame = Math.floor(p.animTime) % HERO_SPRITES.run.length;
        rows = HERO_SPRITES.run[frame];
      }
      drawHeroFrame(ctx, rows, p.color, p.facing < 0);

      ctx.restore();
    }
  }

  LD.CANVAS_W = CANVAS_W;
  LD.CANVAS_H = CANVAS_H;
  LD.GAME_SCALE = GAME_SCALE;
  LD.GAME_OFF_X = GAME_OFF_X;
  LD.MAP_NODES = MAP_NODES;
  LD.UI_RECTS = UI_RECTS;
  LD.Renderer = Renderer;
})(window);
