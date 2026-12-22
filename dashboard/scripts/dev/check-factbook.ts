import fs from "node:fs";
for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
}
import("../../lib/brands/factbook").then(async ({ loadFactbook, factbookEntryCount, factbookNeedsConfirmation }) => {
  for (const brand of ["sample_insurer", "example_clinic"]) {
    try {
      const s = await loadFactbook(brand);
      console.log(brand, {
        availability: s.availability,
        entries: factbookEntryCount(s.factbook.payload),
        confirmed: s.availability ? !factbookNeedsConfirmation(s.factbook) : false,
        restrictions: s.factbook.payload.restrictions.length,
      });
    } catch (e) { console.log(brand, "ERR", (e as Error).message); }
  }
});
