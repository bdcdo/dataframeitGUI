export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      // O await em loop é o núcleo deste helper de concorrência limitada: cada
      // worker processa itens em série; o paralelismo vem dos N workers. O
      // Promise.all que a regra sugeriria é justamente o que estamos limitando.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      results[i] = await fn(items[i], i);
    }
  };
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
