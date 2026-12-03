import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from './auth.decorator.js';
import { CHECKS_OWN_CALLER_KEY, PERMISSION_KEY } from './permission.decorator.js';

/**
 * Every API route says who may call it: `@Public` (with its own check, such
 * as the internal-token guard), `@RequirePermission`, or `@ChecksOwnCaller`
 * (the handler checks its caller itself). The permission guard lets a user token
 * through a route that says none of these, so this test fails the build
 * instead of leaving a route open by omission.
 */

const SRC = join(__dirname, '..');
const CONTROLLER_DECORATOR = /^\s*@Controller\(/gm;

/** Every source file that declares a controller, whatever it is called. */
function controllerFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return controllerFiles(path);
    if (!name.endsWith('.ts') || name.endsWith('.spec.ts') || name.endsWith('.d.ts')) return [];
    return (readFileSync(path, 'utf8').match(CONTROLLER_DECORATOR) ?? []).length > 0 ? [path] : [];
  });
}

/** Methods a controller has, its parents' included. */
function methodNames(controller: { prototype: object }): string[] {
  const names = new Set<string>();
  for (let proto: object | null = controller.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) names.add(name);
  }
  names.delete('constructor');
  return [...names];
}

function marked(key: string, target: object, handler: object): boolean {
  return Boolean(Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, target));
}

function hasPermission(target: object, handler: object): boolean {
  const required = (Reflect.getMetadata(PERMISSION_KEY, handler) ?? Reflect.getMetadata(PERMISSION_KEY, target)) as unknown[] | undefined;
  return Array.isArray(required) && required.length > 0;
}

describe('every API route says who may call it', () => {
  it('has @Public, @RequirePermission or @ChecksOwnCaller', async () => {
    const files = controllerFiles(SRC);
    expect(files.length).toBeGreaterThan(50);
    const open: string[] = [];
    for (const file of files) {
      const module = (await import(file)) as Record<string, unknown>;
      const controllers = Object.values(module).filter(
        (exported): exported is { name: string; prototype: Record<string, unknown> } =>
          typeof exported === 'function' && Reflect.getMetadata(PATH_METADATA, exported) !== undefined,
      );
      // A controller the test cannot import (not exported) cannot be checked.
      const declared = (readFileSync(file, 'utf8').match(CONTROLLER_DECORATOR) ?? []).length;
      if (controllers.length < declared) {
        open.push(`${relative(SRC, file)}: declares ${declared} controller(s) but exports ${controllers.length}`);
      }
      for (const exported of controllers) {
        const proto = exported.prototype;
        for (const name of methodNames(exported)) {
          const handler = proto[name];
          if (typeof handler !== 'function') continue;
          if (Reflect.getMetadata(METHOD_METADATA, handler) === undefined) continue;
          const covered = marked(IS_PUBLIC_KEY, exported, handler)
            || hasPermission(exported, handler)
            || marked(CHECKS_OWN_CALLER_KEY, exported, handler);
          if (!covered) open.push(`${relative(SRC, file)} ${exported.name}.${name}`);
        }
      }
    }
    expect(open).toEqual([]);
  }, 120_000);
});
