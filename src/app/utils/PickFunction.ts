const pick = <T extends Record<string, unknown>, K extends keyof T>(
    object: T,
    keys: K[]
  ): Partial<T> => {
    const result: Partial<T> = {};
    for (const key of keys) {
      // Used on query strings: repeated parameters (arrays) are ignored.
      if (
        object &&
        Object.prototype.hasOwnProperty.call(object, key) &&
        typeof object[key] === 'string'
      ) {
        result[key] = object[key];
      }
    }
  
    return result;
  };
  

  export default pick