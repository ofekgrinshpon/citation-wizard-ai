#!/usr/bin/env node
// Offline check of caller-supplied PDFs. No source text output, credentials or database access.
import { readFileSync, statSync } from "node:fs";
import { extractText } from "unpdf";
import { readPublicationPages } from "../supabase/functions/legal-research-v2/corpus/publications.ts";

const [id, file, ...locators] = process.argv.slice(2);
try {
  if (!id || !file || !locators.length) throw Error("Expected id, local PDF, and one or more locators");
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw Error("Invalid local file");
  const publication = await readPublicationPages(id, readFileSync(file), locators, data => extractText(data));
  if (!publication) throw Error("Unrecognized revision, locator or absent PDF page");
  const matches = publication.matches.map(({ discovery_pages, ...match }) => ({
    ...match, characters: discovery_pages.map(p => p.text.length),
  }));
  console.log(JSON.stringify({ ...publication, matches }, null, 2));
} catch (error) {
  console.error(error.code ? "Cannot read local PDF" : error.message);
  process.exitCode = 1;
}
