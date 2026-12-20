/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { mkdtempDisposable, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

// 宿主助手固定写到仓库根目录。本插件测试只在自己的 tests 下创建并清理本次目录。
export async function temporaryDirectory(t: TestContext) {
  const base = await realpath(import.meta.dirname);
  const directory = await mkdtempDisposable(join(base, "whale-ledger-"));
  t.after(async () => {
    if (dirname(directory.path) !== base || await realpath(directory.path) !== directory.path)
      throw new Error("Refusing cleanup outside the owned fixture directory");
    await directory.remove();
  });
  return directory.path;
}
