/**
 * #314: every text ZOH writes goes out as plain text. iMessage shows markdown as typed (**this**), so code takes it
 * out rather than a prompt rule. Links, sums ("5*3"), names_with_underscores and emoji are left as they are.
 */
export function plainText(text: string): string {
  // Links first, out of reach of the rest: a markdown link becomes its words and the link.
  const links: string[] = [];
  const hold = (link: string) => `\u0000${links.push(link) - 1}\u0000`;
  let out = text
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, words: string, link: string) => `${words}: ${hold(link)}`)
    .replace(/https?:\/\/\S+/g, hold);
  out = out
    .split("\n")
    .map((line) => line.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/^(\s*)[-*]\s+/, "$1• "))
    .join("\n")
    // Paired marks around words, never inside one: **bold**, __bold__, *italic*, _italic_, `code`.
    .replace(/(^|[^\w*])\*\*(\S(?:[^*\n]*\S)?)\*\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])__(\S(?:[^_\n]*\S)?)__(?!\w)/g, "$1$2")
    .replace(/(^|[^\w*])\*(\S(?:[^*\n]*\S)?)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_(\S(?:[^_\n]*\S)?)_(?!\w)/g, "$1$2")
    .replace(/`([^`\n]+)`/g, "$1");
  return out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => links[Number(i)]!);
}
