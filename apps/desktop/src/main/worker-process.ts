import { setWorkerLogRole, type WorkerLogRole } from 'quotern-core';
import { restoreNativeTrapHandler } from './native-crash-signals';

export function initializeWorkerProcess(role: WorkerLogRole): void {
  restoreNativeTrapHandler();
  setWorkerLogRole(role);
  // 在 macOS 上设置进程标题会让 libuv 向 LaunchServices 注册，Dock 随之多出一个应用。
  if (process.platform !== 'darwin') process.title = `tud-${role}`;
}
