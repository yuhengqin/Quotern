// Executed by macOS osascript (JavaScript for Automation), outside the app.
ObjC.import('AppKit');
ObjC.import('ApplicationServices');

const attributes = $(['AXRole', 'AXSubrole', 'AXTitle', 'AXDescription', 'AXValue', 'AXChildren']);
function snapshot(element) {
  const result = Ref();
  if ($.AXUIElementCopyMultipleAttributeValues(element, attributes, 0, result) !== 0) return null;
  const values = ObjC.castRefToObject(result[0]);
  function stringAt(index) {
    const value = values.objectAtIndex(index);
    return $.CFGetTypeID(value) === $.CFStringGetTypeID() ? ObjC.unwrap(value) : '';
  }
  const children = values.objectAtIndex(5);
  const nodes = [];
  if ($.CFGetTypeID(children) === $.CFArrayGetTypeID()) {
    for (let i = 0; i < children.count; i++) {
      const child = snapshot(children.objectAtIndex(i));
      if (child) nodes.push(child);
    }
  }
  return { element, role: stringAt(0), subrole: stringAt(1), text: [stringAt(2), stringAt(3), stringAt(4)].filter(Boolean), children: nodes };
}

function find(node, predicate) {
  if (!node) return null;
  if (predicate(node)) return node;
  for (const child of node.children) {
    const result = find(child, predicate);
    if (result) return result;
  }
  return null;
}

function until(read, label) {
  const end = Date.now() + 90000;
  do {
    const value = read();
    if (value) return value;
    delay(0.4);
  } while (Date.now() < end);
  throw Error('Timed out reading ' + label + ' from the packaged Quotern window');
}

function run([action, pid, path, title, model, expected]) {
  if (action !== 'quit' && !$.AXIsProcessTrusted()) throw Error('The macOS test session needs Accessibility access to read the packaged window');
  if (action === 'preflight') {
    if (Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier('dev.quotern.desktop').count) > 0) {
      throw Error('A Quotern application is already running in this login session');
    }
    return;
  }
  const app = until(() => {
    const candidate = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
    return candidate && candidate.bundleURL && candidate.bundleURL.path ? candidate : null;
  }, 'running application bundle');
  const expectedPath = ObjC.unwrap($.NSURL.fileURLWithPath(path).URLByResolvingSymlinksInPath.path);
  const actualPath = ObjC.unwrap(app.bundleURL.URLByResolvingSymlinksInPath.path);
  if (actualPath !== expectedPath) throw Error('Expected running bundle ' + expectedPath + ', got ' + actualPath);
  if (action === 'quit') {
    if (!app.terminate) throw Error('macOS rejected the normal Quit request');
    return;
  }
  if (action !== 'session') throw Error('Unknown macOS acceptance action');
  const target = $.AXUIElementCreateApplication(Number(pid));
  const web = () => find(snapshot(target), node => node.role === 'AXWebArea');
  const readHome = () => {
    const home = until(() => find(web(), node => node.text.includes('Total tokens ' + expected)), 'home total');
    return Number(home.text.find(text => text.startsWith('Total tokens ')).slice('Total tokens '.length));
  };
  const homeTokens = readHome();
  const main = find(snapshot(target), node => node.role === 'AXWindow' && find(node, child => child.role === 'AXWebArea'));
  const close = find(main, node => node.subrole === 'AXCloseButton');
  if (!close || $.AXUIElementPerformAction(close.element, $('AXPress')) !== 0) throw Error('Could not close the main window');
  until(() => !find(snapshot(target), node => node.role === 'AXWindow' && find(node, child => child.role === 'AXWebArea')), 'closed main window');
  if (app.isTerminated || !$.NSWorkspace.sharedWorkspace.openURL($.NSURL.fileURLWithPath(path))) throw Error('macOS could not reopen Quotern');
  const reopenedTokens = readHome();
  const button = until(() => find(web(), node =>
    ['AXButton', 'AXPopUpButton'].includes(node.role) && node.text.some(text => text.split('\n')[0] === title)), 'fixture session button');
  if ($.AXUIElementPerformAction(button.element, $('AXPress')) !== 0) throw Error('Could not open the fixture session');
  const detailTokens = until(() => {
    const dialog = find(web(), node => /dialog/i.test(node.role + node.subrole));
    if (!find(dialog, node => node.text.some(text => text.includes(title))) ||
        !find(dialog, node => node.text.some(text => text.includes(model)))) return null;
    // Match the label and its value in the same definition list in the open dialog.
    const list = find(dialog, node => node.role === 'AXList' && find(node, child => child.text.includes('Total tokens')));
    const value = find(list, node => node.text.includes(expected));
    return value ? Number(value.text.find(text => text === expected)) : null;
  }, 'session detail total and model');
  // Check after collection and the session query have started both workers.
  const running = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(app.bundleIdentifier);
  const foreground = [];
  for (let i = 0; i < running.count; i++) {
    const process = running.objectAtIndex(i);
    if (Number(process.activationPolicy) === Number($.NSApplicationActivationPolicyRegular)) {
      foreground.push(Number(process.processIdentifier));
    }
  }
  if (foreground.length !== 1 || foreground[0] !== Number(pid)) {
    throw Error('Expected only the Quotern host in the Dock, found foreground PIDs: ' + foreground.join(', '));
  }
  return JSON.stringify({ homeTokens, reopenedTokens, detailTokens });
}
