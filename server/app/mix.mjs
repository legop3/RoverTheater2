// Add the methods of mixin classes to a class. A large class split by job
// keeps its state in one file and each group of methods in its own.
export function mix(target, ...sources) {
  for (const source of sources)
    for (const key of Object.getOwnPropertyNames(source.prototype))
      if (key !== 'constructor')
        Object.defineProperty(
          target.prototype,
          key,
          Object.getOwnPropertyDescriptor(source.prototype, key),
        );
}
