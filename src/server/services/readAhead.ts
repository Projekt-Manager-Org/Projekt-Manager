/**
 * Reads several items at once and hands out the results in the items' order.
 *
 * No read starts before the consumer asks for the next result, so a slow
 * consumer holds the reading back. An item above `maxBytes` is read alone.
 * Ended early, it waits for the reads under way.
 */

interface ReadAheadOptions<T, R> {
  /** Asked before each read. */
  maxItems: () => number;
  maxBytes: number;
  sizeOf: (item: T) => number;
  /** Must not reject: nobody listens to a read until its turn. */
  read: (item: T) => Promise<R>;
}

export async function* readAhead<T, R>(
  items: AsyncIterable<T>,
  { maxItems, maxBytes, sizeOf, read }: ReadAheadOptions<T, R>,
): AsyncGenerator<[T, R]> {
  const underWay: { item: T; result: Promise<R> }[] = [];
  let bytes = 0;

  const oldest = async (): Promise<[T, R]> => {
    const { item, result } = underWay.shift()!;
    bytes -= sizeOf(item);
    return [item, await result];
  };

  try {
    for await (const item of items) {
      const fits = () => underWay.length < maxItems() && bytes + sizeOf(item) <= maxBytes;
      while (underWay.length > 0 && !fits()) yield await oldest();
      underWay.push({ item, result: read(item) });
      bytes += sizeOf(item);
    }
    while (underWay.length > 0) yield await oldest();
  } finally {
    await Promise.all(underWay.map(({ result }) => result));
  }
}
