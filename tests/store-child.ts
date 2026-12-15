// Opens the store in its own process, for the conformance suite's concurrent-start check. Prints the store's kind.
import { closeStores, withStore } from "../src/store";

const root = process.argv[2]!;
console.log(await withStore(root, async (store) => store.kind));
await closeStores();
