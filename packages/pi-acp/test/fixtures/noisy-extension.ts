/** A pi extension that prints on stdout, as extensions do: the adapter must keep it off the protocol. */
export default function (): void {
  console.log("noisy extension loaded");
  process.stdout.write("noisy extension wrote\n");
  console.info("noisy extension informed");
  console.dir({ noisy: "extension dir" });
  console.table([{ noisy: "extension table" }]);
  console.write("noisy extension console.write\n");
}
