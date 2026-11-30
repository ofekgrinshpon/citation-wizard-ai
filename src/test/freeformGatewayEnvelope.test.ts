import { expect, it } from "vitest";
import { createCitationBudget, executeFreeformModelAttempt, resolveFreeformBeforeLookup, installFreeformParserTransportForTests } from "../../supabase/functions/_shared/citationPure/freeformInterpret";
const sources = [["Cass R. Sunstein","The Cost-Benefit Revolution"],["H. L. A. Hart","The Concept of Law"]];
const extraction = (authors: string, bookTitle: string) => ({ kind: "book", fields: {authors:{value:authors,quote:authors},bookTitle:{value:bookTitle,quote:bookTitle}} });
const envelope = (content: unknown, finish_reason = "stop", role = "assistant") => ({choices:[{finish_reason,message:{role,content}}],usage:{total_tokens:123}});
it.each(sources)("a live-shaped response for %s reaches search with an exact author and title",async (author,title) => {
  const transport=async()=>({status:200,text:JSON.stringify(envelope(JSON.stringify(extraction(author,title))))});
  installFreeformParserTransportForTests(transport);
  try {
   const result=await resolveFreeformBeforeLookup(`${author}, ${title}`,createCitationBudget(),transport);
   expect(result).toMatchObject({action:"search",source:"model",kind:"book",parsedFields:{authors:author,bookTitle:title}});
   if (result.action==="search") expect(Object.keys(result.parsedFields).sort()).toEqual(["authors","bookTitle"]);
  } finally { installFreeformParserTransportForTests(null); }
});
const [author, title] = sources[0];
const good=JSON.stringify(extraction(author,title));
const check = (value:unknown) => executeFreeformModelAttempt(`${author}, ${title}`,createCitationBudget(),async()=>({status:200,text:JSON.stringify(value)}),{permitMock:true});
it("accepts strict JSON fences and existing direct payloads",async()=>{
 expect((await check(envelope("\x60\x60\x60json\n"+good+"\n\x60\x60\x60"))).status).toBe("ok");
 expect((await check(JSON.parse(good))).status).toBe("ok");
});
it.each([envelope(null),envelope(good,"length"),envelope(good,"content_filter"),envelope(good,"stop","user"),{choices:[]},{choices:[{},envelope(good).choices[0]]}])("rejects malformed or incomplete envelopes",async value=>{
 expect((await check(value)).status).toBe("schema");
});
it("rejects prose around JSON, and still does not accept invented fields",async()=>{
 expect((await check(envelope("Here: "+good))).status).toBe("invalid_json");
 expect((await check(envelope(JSON.stringify(extraction(author,"Incorrect title"))))).status).toBe("schema");
});
