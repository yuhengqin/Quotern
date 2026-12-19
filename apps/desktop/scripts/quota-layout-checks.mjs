import assert from 'node:assert/strict';

async function reloadLayout(window) {
  await window.reload();
  // A new document loses the fixture's style tag, including the palette transition override.
  await window.webContents.insertCSS('*, *::before, *::after { animation-duration: 0s !important; transition: none !important; }');
}

/** Uses only the fixture runtime and real pointer/keyboard events, never live user preferences. */
export async function exerciseQuotaLayout({ client, window, mode, quota, publish, failNextSave, until, shot }) {
  const saved = { providers: quota.providers, preferences: quota.preferences };
  const original = quota.providers[0], a = 'layout-codex', b = 'layout-cursor', c = 'layout-research';
  const copy = (id, label, providerId = 'codex') => ({ ...structuredClone(original), id, label, providerId, profileLabel: undefined,
    provenance: { ...original.provenance, accountRef: `synthetic-${id}` } });
  const states = ['layout-claude', 'layout-gemini', 'layout-zcode', 'layout-antigravity'];
  const initial = [a, b, c, ...states];
  quota.providers = [copy(a, 'Codex'), copy(b, 'Cursor', 'cursor'), { ...copy(c, 'Codex · 研究用账号名称'), resetCredits: 0 },
    ...states.map((id, index) => ({ ...copy(id, ['Claude', 'Gemini CLI', 'ZCode', 'Antigravity'][index], ['claude', 'gemini', 'zcode', 'antigravity'][index]), windows: [], details: [], resetCredits: null, status: 'expired', planLabel: null }))];
  quota.providers[0].windows.find(window => window.id === 'five-hour').usedPercent = 24;
  quota.providers[0].analyses['five-hour'] = { paceDifference: 20, etaAt: null, trend: [], paceBasis: 'uniform' };
  quota.providers[0].resetCreditExpirations = Array.from({ length: original.resetCredits }, (_, i) => Math.floor(Date.now() / 1000) + (i + 1) * 86400);
  quota.providers[1].windows[1].usedPercent = 78;
  quota.providers[1].windows[1].resetsAt = quota.providers[1].windows[0].resetsAt;
  quota.preferences = { ...saved.preferences, providerOrder: ['temporarily-hidden', ...initial], compact: false };
  const textButton = text => `[...document.querySelectorAll('button')].find(el=>el.textContent.trim()===${JSON.stringify(text)})`;
  const item = id => `document.querySelector('[data-quota-layout-item="${id}"]')`;
  const handle = id => `${item(id)}.querySelector('[data-quota-drag-handle]')`;
  const order = () => client.evaluate('[...document.querySelectorAll("[data-quota-layout-item]")].map(el=>el.dataset.quotaLayoutItem)');
  const expectOrder = async ids => { const expected = [...ids, ...states.filter(id => !ids.includes(id))]; await until(async () => JSON.stringify(await order()) === JSON.stringify(expected), mode + ' order ' + expected.join(',')); };
  const noDetails = async () => assert.equal(await client.evaluate('Boolean(document.querySelector("[role=dialog]"))'), false, 'arranging never opens card details');
  const start = async () => {
    await client.click(textButton('编辑布局'));
    await until(() => client.evaluate(`document.querySelectorAll("[data-quota-drag-handle]").length === ${initial.length} && document.activeElement?.hasAttribute("data-quota-drag-handle")`), mode + ' arrangement mode and entry focus');
  };
  const menuMove = async (id, label) => { await client.click(`${item(id)}.querySelector('button[aria-label^="移动"]')`); await client.click(textButton(label)); await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), 'move menu closes'); };
  const reload = async () => { await reloadLayout(window); await until(() => client.evaluate(`document.querySelectorAll("[data-quota-layout-item]").length === ${initial.length}`), mode + ' layout loaded'); };
  const statusGrid = () => client.evaluate(`(async () => {
    const group = document.querySelector('[data-quota-status-group]');
    // The card reorder uses WAAPI, independent of the fixture's CSS motion override.
    await Promise.allSettled(Array.from(group.children).flatMap(item => item.getAnimations().map(animation => animation.finished)));
    const bounds = group.getBoundingClientRect();
    const grid = group.closest('section').getBoundingClientRect();
    const items = Array.from(group.children, child => child.getBoundingClientRect());
    return {
      fullWidth: Math.abs(bounds.width - grid.width) < 1,
      columns: new Set(items.map(item => item.left)).size,
      rows: new Set(items.map(item => item.top)).size,
      overflow: document.documentElement.scrollWidth > innerWidth + 1,
    };
  })()`);
  try {
    publish(); await reload(); await expectOrder(initial);
    assert.deepEqual(await statusGrid(), { fullWidth: false, columns: 1, rows: 4, overflow: false }, mode + ' short status group remains in one column');
    const shortLayout = quota.providers;
    const extraStatuses = Array.from({ length: 9 }, (_, index) => ({
      ...structuredClone(shortLayout.at(-1)), id: `layout-extra-${index}`,
    }));
    quota.providers = [shortLayout[0], ...shortLayout.slice(3), ...extraStatuses];
    publish();
    await client.evaluate('window.dispatchEvent(new Event("focus")); true');
    await until(() => client.evaluate('document.querySelectorAll("[data-status-row]").length === 13'), mode + ' long status group loaded');
    for (const [width, columns] of [[1120, 4], [800, 2], [390, 1]]) {
      await client.call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      assert.deepEqual(await statusGrid(), { fullWidth: true, columns, rows: Math.ceil(13 / columns), overflow: false }, mode + ' long status group at ' + width + 'px');
      await shot(client, `${mode}-quota-status-${width}`);
    }
    await client.call('Emulation.clearDeviceMetricsOverride');
    quota.providers = shortLayout;
    publish(); await reload(); await expectOrder(initial);
    const fiveHour = await client.evaluate(`(() => {
      const card = ${item(a)};
      const bar = [...card.querySelectorAll('[role=progressbar]')].find(el => el.getAttribute('aria-valuenow') === '76');
      if (!bar) return null;
      let row = bar.parentElement;
      while (row && !(row.querySelector('[data-quota-window-value]') && row.querySelector('[data-quota-reset-time]') && row.querySelectorAll('[role=progressbar]').length === 1)) row = row.parentElement;
      if (!row) return null;
      const value = row.querySelector('[data-quota-window-value]'), reset = row.querySelector('[data-quota-reset-time]');
      const valueRect = value.getBoundingClientRect(), resetRect = reset.getBoundingClientRect();
      const valueColor = getComputedStyle(value).color;
      const segments = [...bar.querySelectorAll('[data-quota-segment]')];
      return { value: value.textContent.trim(), segmentCounts: [...card.querySelectorAll('[role=progressbar]')].map(el => el.querySelectorAll('[data-quota-segment]').length),
        widths: segments.map(segment => 100 * segment.firstElementChild.getBoundingClientRect().width / segment.getBoundingClientRect().width),
        valueColor, fillColor: segments[0]?.firstElementChild ? getComputedStyle(segments[0].firstElementChild).backgroundColor : null,
        marker: Boolean(bar.querySelector('[data-quota-pace-marker]')), accessibleValue: bar.getAttribute('aria-label'), pace: card.querySelector('[data-quota-summary]')?.textContent,
        valueRect: { right: valueRect.right, top: valueRect.top, bottom: valueRect.bottom }, resetRect: { left: resetRect.left, top: resetRect.top, bottom: resetRect.bottom } };
    })()`);
    assert.ok(fiveHour, mode + ' 5h row contains its value and reset action');
    assert.equal(fiveHour.value, '76%', mode + ' displays remaining quota');
    assert.deepEqual(fiveHour.segmentCounts, [12, 12], mode + ' renders 12 segments in each quota bar');
    assert.equal(fiveHour.widths.length, 12, mode + ' renders 12 quota segments');
    for (const [index, width] of fiveHour.widths.entries()) {
      const expected = index < 9 ? 100 : index === 9 ? 12 : 0;
      assert.ok(Math.abs(width - expected) < 0.01, mode + ' segment ' + (index + 1) + ' visible fill');
    }
    assert.equal(fiveHour.valueColor, fiveHour.fillColor, mode + ' remaining value and filled segments share a color');
    const rangeColor = () => client.evaluate(`getComputedStyle(${textButton('7D')}).backgroundColor`);
    assert.equal(fiveHour.fillColor, await rangeColor(), mode + ' normal quota uses the exact selected 7D background color');
    assert.equal(fiveHour.marker, false, mode + ' quota bars have no pace marker');
    assert.match(fiveHour.accessibleValue, /剩余 76%/);
    assert.match(fiveHour.pace, /额度消耗较慢/);
    assert.ok(fiveHour.resetRect.left >= fiveHour.valueRect.right && fiveHour.resetRect.top < fiveHour.valueRect.bottom && fiveHour.resetRect.bottom > fiveHour.valueRect.top, mode + ' reset is to the right of and aligned with remaining quota');
    const colors = () => client.evaluate(`(() => {
      const read = (card, remaining) => {
        const bar = [...card.querySelectorAll('[role=progressbar]')].find(el => el.getAttribute('aria-valuenow') === remaining);
        let row = bar?.parentElement;
        while (row && !(row.querySelector('[data-quota-window-value]') && row.querySelectorAll('[role=progressbar]').length === 1)) row = row.parentElement;
        const value = row?.querySelector('[data-quota-window-value]'), fill = bar?.querySelector('[data-quota-segment] > *');
        return value && fill ? { value: getComputedStyle(value).color, fill: getComputedStyle(fill).backgroundColor } : null;
      };
      return [read(${item(a)}, '76'), read(${item(a)}, '8'), read(${item(b)}, '22')];
    })()`);
    const openSettings = async () => {
      window.show(); window.focus();
      await until(() => client.evaluate('document.visibilityState === "visible"'), mode + ' settings window visible');
      await client.evaluate(`window.dispatchEvent(new CustomEvent('tud:open-settings', { detail: ${mode === 'desktop' ? "{tab:'appearance'}" : '{}'} })); true`);
      await until(() => client.evaluate('Boolean(document.querySelector("input[name=accent-palette]"))'), mode + ' accent palette selector');
    };
    const selectPalette = async palette => {
      await client.click(`document.querySelector('input[name="accent-palette"][value="${palette}"]').closest('label')`);
      await until(() => client.evaluate(`document.documentElement.dataset.palette === ${JSON.stringify(palette)}`), mode + ' palette ' + palette);
    };
    const closeSettings = async () => {
      window.show(); window.focus();
      await client.key('Escape');
      await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), mode + ' settings close');
    };
    const originalPalette = await client.evaluate('document.documentElement.dataset.palette');
    await openSettings();
    if (originalPalette === 'violet') await selectPalette('theme');
    await until(async () => (await colors()).every(color => color && color.value === color.fill), mode + ' baseline quota colors settle');
    const beforeAccent = await colors();
    assert.ok(beforeAccent.every(Boolean), mode + ' normal and warning quota colors are available');
    for (const color of beforeAccent) assert.equal(color.value, color.fill, mode + ' quota number and fill share a color');
    assert.notEqual(beforeAccent[1].value, beforeAccent[2].value, mode + ' warning thresholds have distinct colors');
    await selectPalette('violet');
    await until(async () => { const current = await colors(); return current[0] && current[0].value !== beforeAccent[0].value && current[0].value === current[0].fill; }, mode + ' normal quota follows violet accent');
    const violetAccent = await colors();
    for (const color of violetAccent) assert.equal(color.value, color.fill, mode + ' violet quota number and fill share a color');
    assert.equal(violetAccent[0].fill, await rangeColor(), mode + ' violet normal quota matches the selected 7D background');
    assert.deepEqual(violetAccent.slice(1), beforeAccent.slice(1), mode + ' warning colors stay unchanged with violet accent');
    await closeSettings();
    await shot(client, `${mode}-quota-accent-violet`);
    await openSettings(); await selectPalette(originalPalette); await closeSettings();
    assert.equal(await client.evaluate(`${item(b)}.querySelectorAll('[data-quota-reset-time]').length`), 1, mode + ' shows one action for a shared reset');
    assert.match(await client.evaluate(`${item(b)}.querySelector('[data-quota-common-reset]').textContent`), /统一重置/, mode + ' identifies a shared countdown');
    for (const [id, count] of [[a, original.resetCredits], [c, 0]]) {
      const badge = `${item(id)}.querySelector('[data-quota-reset-credits]')`;
      assert.equal(await client.evaluate(`${badge}?.textContent`), `x${count}`, mode + ' displays the known reset card count');
      assert.equal(await client.evaluate(`${badge}?.getAttribute('aria-label')`), `可重置 ${count} 次`);
    }
    await shot(client, `${mode}-reset-card-count`);
    const remainingStyles = scope => client.evaluate(`(() => {
      const value = ${scope}.querySelector('[data-quota-window-value]'), label = value?.closest('[data-quota-remaining]');
      if (!value || !label) return null;
      const number = getComputedStyle(value), text = getComputedStyle(label);
      return { value: value.textContent.trim(), text: label.textContent.trim(), numberSize: parseFloat(number.fontSize), textSize: parseFloat(text.fontSize), textWeight: parseInt(text.fontWeight, 10), numberColor: number.color, textColor: text.color };
    })()`);
    const assertRemainingStyles = (styles, detail) => {
      assert.ok(styles, mode + ' remaining quota has a value and label');
      assert.match(styles.value, /^\d+%$/);
      assert.equal(styles.text, `剩余 ${styles.value}`);
      assert.ok(detail ? styles.textSize < styles.numberSize : styles.textSize <= styles.numberSize, mode + ' remaining label is small');
      assert.ok(styles.textWeight <= 400, mode + ' remaining label has regular weight');
      assert.notEqual(styles.textColor, styles.numberColor, mode + ' remaining label and number have distinct colors');
    };
    assertRemainingStyles(await remainingStyles(item(a)), false);
    await client.click(`${item(a)}.querySelector('[data-quota-reset-credits]')`);
    const modal = 'document.querySelector("[data-slot=modal-dialog]")';
    const detailCredits = 'document.querySelector("[data-slot=modal-dialog] [data-quota-detail-credits]")';
    const dates = 'document.querySelector("[data-quota-credit-dates]")';
    await until(() => client.evaluate(`${detailCredits}?.getAttribute('aria-expanded') === 'true'`), mode + ' reset card opens its expiry dates directly');
    await until(() => client.evaluate(`Boolean(${dates})`), mode + ' expiry date popover opens');
    const dateCount = await client.evaluate(`${dates}.querySelectorAll('li time').length`);
    assert.equal(dateCount, original.resetCredits);
    assertRemainingStyles(await remainingStyles(modal), true);
    assert.equal(await client.evaluate('Boolean(document.querySelector("[role=dialog] [data-quota-pace-marker]"))'), false);
    await client.key('Escape');
    await until(() => client.evaluate(`Boolean(${modal}) && !${dates} && ${detailCredits}?.getAttribute('aria-expanded') === 'false' && document.activeElement === ${detailCredits}`), mode + ' Escape closes dates and returns focus to detail count');
    const measureModal = () => client.evaluate(`(() => { const { x, y, width, height } = ${modal}.getBoundingClientRect(); return { x, y, width, height }; })()`);
    const parentRect = await measureModal();
    await client.key('Enter');
    await until(() => client.evaluate(`${detailCredits}?.getAttribute('aria-expanded') === 'true' && Boolean(${dates})`), mode + ' Enter reopens expiry dates');
    assert.equal(await client.evaluate(`${dates}.querySelectorAll('li time').length`), dateCount, mode + ' reopening retains expiry dates');
    const reopenedRect = await measureModal();
    for (const axis of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(parentRect[axis] - reopenedRect[axis]) <= 1, mode + ' expiry popover preserves parent ' + axis);
    await client.key('Escape');
    await until(() => client.evaluate(`Boolean(${modal}) && !${dates} && document.activeElement === ${detailCredits}`), mode + ' second Escape closes dates');
    await client.key('Escape');
    await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), 'reset credit details close');
    await until(() => client.evaluate(`document.activeElement === ${item(a)}.querySelector('[data-quota-reset-credits]')`), 'focus returns to the reset-card count');
    await client.click(`${item(states[3])}.querySelector('[data-quota-card]')`);
    await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog]"))'), 'status details open before a sibling changes type');
    const changingStatus = quota.providers.find(provider => provider.id === states[1]);
    changingStatus.windows = structuredClone(original.windows); changingStatus.resetCredits = 2; publish();
    await client.evaluate('window.dispatchEvent(new Event("focus")); true');
    await until(() => client.evaluate(`${item(states[1])}?.querySelectorAll('[role=progressbar]').length === 2`), 'another status item becomes an allowance');
    assert.equal(await client.evaluate('document.querySelectorAll("[role=dialog]").length'), 1, 'a sibling receiving an allowance does not unmount the open status details');
    changingStatus.windows = []; changingStatus.resetCredits = null; publish();
    await client.evaluate('window.dispatchEvent(new Event("focus")); true');
    await until(() => client.evaluate(`${item(states[1])}?.hasAttribute('data-status-row')`), 'status grouping returns');
    assert.equal(await client.evaluate('document.querySelectorAll("[role=dialog]").length'), 1, 'merging status groups preserves open details');
    await client.key('Escape');
    await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), 'status details close');
    await start();
    await until(() => client.evaluate('document.activeElement?.hasAttribute("data-quota-drag-handle")'), 'entering arrangement gives keyboard focus a useful target');
    await client.click(handle(a));
    await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog]"))'), 'clicking the grip still opens its move menu');
    await client.key('Escape');
    await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), 'grip move menu closes');
    await client.click(`${item(a)}.querySelector('[role=progressbar]')`); await noDetails();
    await menuMove(c, '移到最前'); await expectOrder([c, a, b]);
    assert.deepEqual(quota.preferences.providerOrder, ['temporarily-hidden', ...initial], 'menu move is only a draft');
    await client.click('document.querySelector("section[aria-label=订阅额度] label")');
    assert.equal(quota.preferences.compact, false, 'compact is also only a draft');
    await client.click(textButton('取消')); await expectOrder(initial);
    await until(() => client.evaluate('document.activeElement?.textContent === "编辑布局"'), 'cancel restores entry focus');

    await start(); await menuMove(c, '移到最前'); await expectOrder([c, a, b]);
    quota.providers[0].windows[0].usedPercent = 33; publish();
    await expectOrder([c, a, b]);
    await client.click('document.querySelector("section[aria-label=订阅额度] label")');
    failNextSave(); await client.click(textButton('完成'));
    await until(() => client.evaluate('Boolean([...document.querySelectorAll("[role=alert]")].find(el=>el.textContent.includes("排列保存失败")))'), 'failed save retains a retry');
    await expectOrder([c, a, b]); assert.equal(quota.preferences.compact, false);
    await shot(client, `${mode}-layout-save-failure`);
    await client.click(textButton('重试保存'));
    await until(() => client.evaluate('!document.querySelector("[data-quota-drag-handle]")'), 'save exits arrangement');
    assert.deepEqual(quota.preferences.providerOrder, ['temporarily-hidden', c, a, b, ...states], 'saving preserves invisible identities');
    assert.equal(quota.preferences.compact, true); await reload(); await expectOrder([c, a, b]);

    await start();
    await client.evaluate(`${handle(b)}.focus(); true`); await client.key('Home'); await expectOrder([b, c, a]);
    await until(() => client.evaluate(`document.activeElement?.closest("[data-quota-layout-item]")?.dataset.quotaLayoutItem === ${JSON.stringify(b)}`), 'keyboard move retains source focus');
    await menuMove(b, '下移'); await expectOrder([c, b, a]);
    await menuMove(a, '上移'); await expectOrder([c, a, b]);

    const points = async (source, target, after = false) => {
      await client.evaluate(`${item(source)}.scrollIntoView({block:'center'}); true`);
      return client.evaluate(`(() => { const source=${item(source)}, destination=${item(target)}, from=source.querySelector('[data-quota-card]').getBoundingClientRect(), to=destination.getBoundingClientRect(), vertical=destination.hasAttribute('data-status-row'); return {from:{x:from.left+from.width/2,y:from.top+from.height*.65},to:{x:vertical ? to.left+to.width/2 : to.left+${after ? 'to.width-8' : '8'},y:vertical ? to.top+${after ? 'to.height-8' : '8'} : to.top+to.height/2}}; })()`);
    };
    const press = async point => client.call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
    const move = async point => client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point, button: 'left', buttons: 1 });
    const release = async point => client.call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
    let p = await points(b, c);
    await press(p.from); await move({ x: p.from.x + 10, y: p.from.y }); await move(p.to);
    await until(() => client.evaluate('Boolean(document.querySelector("[data-quota-drop-indicator]"))'), 'explicit drop indicator');
    await shot(client, `${mode}-layout-drag-indicator`);
    await release(p.to); await expectOrder([b, c, a]); await noDetails();
    p = await points(a, b);
    await press(p.from); await move(p.to); await client.key('Escape'); await release(p.to);
    await expectOrder([b, c, a]); await noDetails();
    assert.equal(await client.evaluate('document.documentElement.hasAttribute("data-quota-dragging")'), false, 'Escape cleans up drag state');
    await client.click(textButton('取消')); await expectOrder([c, a, b]);

    await client.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
    await start();
    await client.evaluate(`${item(c)}.scrollIntoView({block:'start'}); true`);
    await shot(client, `${mode}-layout-narrow`);
    assert.equal(await client.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), true, 'narrow arrangement does not overflow');
    const touch = await client.evaluate(`(() => { const from=${item(c)}.querySelector('[data-quota-card]').getBoundingClientRect(), to=${item(b)}.getBoundingClientRect(); return {from:{x:from.left+from.width/2,y:from.top+from.height*.65},to:{x:to.left+to.width/2,y:to.bottom-8}}; })()`);
    await client.call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...touch.from, id: 1 }] });
    await client.call('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...touch.to, id: 1 }] });
    await client.call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expectOrder([a, b, c]); await noDetails();
    await client.click(textButton('取消'));
    await client.call('Emulation.clearDeviceMetricsOverride');
    await client.click(`${item(c)}.querySelector('[data-quota-card]')`);
    await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog]"))'), 'normal details still work');
    await client.key('Escape');
    await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), 'details close');

    await start(); await menuMove(b, '移到最前'); await expectOrder([b, c, a]);
    const temporarilyAbsent = quota.providers.find(provider => provider.id === b);
    quota.providers = quota.providers.filter(provider => provider.id !== b); publish();
    await client.evaluate('window.dispatchEvent(new Event("focus")); true');
    await until(() => client.evaluate(`document.querySelectorAll("[data-quota-layout-item]").length === ${initial.length - 1}`), 'background update hides an account');
    await client.click(textButton('完成'));
    await until(() => client.evaluate('!document.querySelector("[data-quota-drag-handle]")'), 'save after an account disappears');
    assert.deepEqual(quota.preferences.providerOrder, ['temporarily-hidden', b, c, a, ...states], 'save retains the draft position of an account hidden by a background update');
    quota.providers.splice(1, 0, temporarilyAbsent); publish();
    await reload(); await expectOrder([b, c, a]);

    await start();
    p = await points(states[3], states[1]);
    await press(p.from); await move(p.to); await release(p.to);
    await expectOrder([b, c, a, states[0], states[3], states[1], states[2]]);
    p = await points(states[3], b);
    await press(p.from); await move(p.to); await release(p.to);
    await expectOrder([states[3], b, c, a, states[0], states[1], states[2]]); await noDetails();
    await until(() => client.evaluate(`document.activeElement?.closest('[data-quota-layout-item]')?.dataset.quotaLayoutItem === ${JSON.stringify(states[3])}`), 'cross-group drag restores the moved status row focus');
    await shot(client, `${mode}-layout-status-cross-group`);
    await client.click(textButton('完成'));
    await until(() => client.evaluate('!document.querySelector("[data-quota-drag-handle]")'), 'mixed order saved');
    await reload(); await expectOrder([states[3], b, c, a, states[0], states[1], states[2]]);
    await client.click(`${item(states[3])}.querySelector('[data-quota-card]')`);
    await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog]"))'), 'status row details remain accessible after moving');
    await client.key('Escape');
    await until(() => client.evaluate('!document.querySelector("[role=dialog]")'), 'close status details');
    await exerciseHomeChannels({ client, window, mode, quota, publish, until, shot, original, order, textButton });
    assert.deepEqual(client.errors, [], 'no runtime exceptions during layout interactions');
  } finally {
    await client.call('Emulation.clearDeviceMetricsOverride');
    quota.providers = saved.providers; quota.preferences = saved.preferences; publish();
  }
}

async function exerciseHomeChannels({ client, window, mode, quota, publish, until, shot, original, order, textButton }) {
  const toggle = 'document.querySelector("[data-quota-others]")';
  const group = 'document.querySelector(\'[data-quota-status-group="others"]\')';
  const refresh = async () => { publish(); await client.evaluate('window.dispatchEvent(new Event("focus")); true'); };
  const channels = structuredClone(quota.preferences.channels);
  const idle = (id, status, method) => ({
    ...structuredClone(original), id, providerId: id, label: id, status, profileLabel: undefined, provenance: undefined,
    windows: [], details: [], resetCredits: null, planLabel: null, fetchedAt: null, service: null,
    access: mode === 'desktop' ? { method, connected: false } : undefined,
  });
  const active = { ...structuredClone(original), id: 'codex', profileLabel: undefined, label: 'Codex' };
  const custom = idle('claude', 'custom-provider', 'official-cli');
  const hidden = [idle('deepseek', 'authorization-required', 'api-key'), idle('gemini', 'not-installed', 'official-cli'),
    idle('copilot', 'not-signed-in', 'official-cli')];
  quota.providers = [active, custom, ...hidden];
  quota.preferences = { ...quota.preferences, providerOrder: ['gemini', 'codex', 'claude', 'deepseek', 'copilot'] };
  await reloadLayout(window);
  await until(() => client.evaluate(`${toggle}?.getAttribute('aria-expanded') === 'false'`), mode + ' unused channels folded');
  assert.deepEqual(await order(), ['codex', 'claude']);
  assert.match(await client.evaluate(`${toggle}.textContent`), /其他渠道（3）/);
  const arrow = () => client.evaluate(`${toggle}.querySelector('svg path').getAttribute('d')`);
  const closedArrow = await arrow();
  assert.equal(await client.evaluate(`(() => {
    const note = document.querySelector('[data-quota-card="claude"] [role="status"]');
    return note.textContent.includes('自定义服务') && note.scrollWidth <= note.clientWidth + 1 && note.scrollHeight <= note.clientHeight + 1;
  })()`), true, 'custom provider message fits on the home page');
  await client.click(textButton('编辑布局'));
  await until(() => client.evaluate('document.querySelectorAll("[data-quota-drag-handle]").length === 2'), 'only edit visible channels');
  await client.click(textButton('完成'));
  await until(() => client.evaluate(`Boolean(${toggle})`), 'back to collapsed layout');
  assert.deepEqual(quota.preferences.providerOrder, ['gemini', 'codex', 'claude', 'deepseek', 'copilot']);
  await client.evaluate(`${toggle}.focus(); true`);
  await client.key('Enter');
  await until(() => client.evaluate(`${group}?.children.length === 3`), 'keyboard expands all unconfigured channels');
  assert.notEqual(await arrow(), closedArrow, 'expanded indicator changes independently of SVG rotation');
  assert.deepEqual(await order(), ['codex', 'claude', 'gemini', 'deepseek', 'copilot']);
  await client.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 820, deviceScaleFactor: 1, mobile: false });
  await client.evaluate(`${toggle}.scrollIntoView({block:"start"}); true`);
  await shot(client, mode + '-other-channels-narrow');
  assert.equal(await client.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), true);
  await client.call('Emulation.clearDeviceMetricsOverride');
  const deepseek = 'document.querySelector(\'[data-quota-card="deepseek"]\')';
  await client.click(mode === 'desktop' ? `${deepseek}.querySelector('button[data-quota-action]')` : deepseek);
  await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog]"))'), 'folded channel opens details');
  if (mode === 'desktop') assert.equal(await client.evaluate('Boolean(document.querySelector(\'[role=dialog] input[type="password"]\'))'), true);
  quota.providers[2] = { ...active, id: 'deepseek', providerId: 'deepseek', label: 'deepseek' };
  await refresh();
  await until(() => client.evaluate('Boolean(document.querySelector("[role=dialog] [data-quota-window]"))'), 'connecting keeps details open');
  await client.key('Escape');
  await until(() => client.evaluate(`${group}?.children.length === 2 && !${group}.contains(${deepseek})`), 'connected channel promoted on close');
  await until(() => client.evaluate(`${deepseek}.contains(document.activeElement)`), 'focus follows a promoted channel');
  await client.click(toggle);
  await until(() => client.evaluate(`${toggle}.getAttribute('aria-expanded') === 'false'`), 'channels collapse again');
  quota.providers[2] = hidden[0];
  quota.providers[0] = idle('codex', 'temporarily-unavailable', 'official-cli');
  await refresh();
  await until(async () => (await order()).join() === 'codex,claude', 'disconnected channel folded, temporary failure stays visible');
  quota.providers = hidden;
  await refresh();
  await until(() => client.evaluate(`${toggle}?.textContent.includes("查看全部渠道") && document.body.innerText.includes("暂未发现已配置的渠道")`), 'empty home offers all channels');
  assert.deepEqual(await order(), []);
  quota.providers = [...hidden, active];
  await refresh();
  await until(async () => (await order()).join() === 'codex', 'background update promotes a channel while collapsed');
  assert.deepEqual(quota.preferences.channels, channels, 'folding never edits channel preferences');
}
