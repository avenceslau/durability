import { createTransformStub, type TransformStub } from '../caller.js';
import { isFunction } from '../predicates.js';

/** Adds capabilities without copying away native methods or changing their receiver. */
export function extendBinding<
  TBinding extends object,
  TExtension extends object,
>(binding: TBinding, extension: TExtension): TBinding & TExtension {
  const added = new Set(Reflect.ownKeys(extension));

  for (const key of added) {
    if (Reflect.has(binding, key)) {
      throw new Error(
        `Binding extension conflicts with existing member ${String(key)}`
      );
    }
  }

  // SAFETY: added members come from TExtension; all other accesses retain TBinding's receiver.
  return new Proxy(binding, {
    get(target, key) {
      const owner = added.has(key) ? extension : target;
      const member = Reflect.get(owner, key, owner);

      return isFunction(member) ? member.bind(owner) : member;
    },
    has(target, key) {
      return added.has(key) || Reflect.has(target, key);
    },
    set(target, key, value) {
      const owner = added.has(key) ? extension : target;

      return Reflect.set(owner, key, value, owner);
    },
  }) as TBinding & TExtension;
}

/** Adds a typed binding capability while preserving normal caller transforms. */
export function createBindingStub<
  TBinding extends object,
  TExtended extends object,
>(
  binding: TBinding,
  extend: (binding: TBinding) => TExtended
): TransformStub<TExtended> {
  if (binding === undefined || binding === null) {
    // Optional environment access must still short-circuit before the extension runs.
    return binding;
  }

  return createTransformStub(extend(binding));
}
