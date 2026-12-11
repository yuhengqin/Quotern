import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sessionSource = fileURLToPath(new URL('../src-tauri/src/macos_session.m', import.meta.url));

test('the macOS wake observer filters sleep and unrelated notifications and only registers once',
  { skip: process.platform !== 'darwin' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'quotern-macos-session-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const probe = join(dir, 'wake.m');
    const executable = join(dir, 'wake');
    await writeFile(probe, `
#import <AppKit/AppKit.h>
#include <assert.h>

extern void quotern_macos_observe_wake(void (*callback)(void));
static int wakeCount;
static void woke(void) {
    assert(NSThread.isMainThread);
    ++wakeCount;
}

int main(void) {
    @autoreleasepool {
        NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
        NSNotificationCenter *center = workspace.notificationCenter;
        quotern_macos_observe_wake(woke);
        quotern_macos_observe_wake(woke);
        [center postNotificationName:NSWorkspaceWillSleepNotification object:workspace];
        [center postNotificationName:NSWorkspaceDidWakeNotification object:nil];
        [NSNotificationCenter.defaultCenter postNotificationName:NSWorkspaceDidWakeNotification object:workspace];
        assert(wakeCount == 0);
        [center postNotificationName:NSWorkspaceDidWakeNotification object:workspace];
        assert(wakeCount == 1);
        [center postNotificationName:NSWorkspaceDidWakeNotification object:workspace];
        assert(wakeCount == 2);
    }
}
`);
    await run('/usr/bin/xcrun', ['clang', '-fobjc-arc', '-fblocks', '-framework', 'AppKit',
      '-framework', 'CoreGraphics', sessionSource, probe, '-o', executable], { timeout: 30_000 });
    await run(executable, [], { timeout: 10_000 });
  });
