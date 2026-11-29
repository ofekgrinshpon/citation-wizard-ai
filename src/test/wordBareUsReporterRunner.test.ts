import {beforeEach, describe, expect, it, vi} from "vitest";
import {runCitation} from "@/lib/runCitation";
import {citationTextOnly} from "@/lib/citationSegments";
import {runForeignLookup, type ForeignLookupInput} from "../../supabase/functions/citation-chat/foreignLookup";
const b=vi.hoisted(()=>({invoke:vi.fn(),classifier:vi.fn()}));
vi.mock("@/integrations/supabase/client",()=>({supabase:{functions:{invoke:b.classifier}}}));
vi.mock("@/lib/functionError",()=>({invokeFunction:b.invoke}));
vi.mock("@/lib/refundResponse",()=>({handleRefundResponse:vi.fn()}));
const brown={ title:"U.S. Reports: Brown v. Board of Education, 347 U.S. 483 (1954). | Library of Congress", url:"https://www.loc.gov/item/usrep347483/" };
const title="The Path of the Law";
const author="Oliver Wendell Holmes Jr.";
const article = (doi:string, vol:number, from:number, to:number, year:number)=>({ title, url:`https://doi.org/${doi}`, snippet:`@article{holmes, title={${title}}, author={Oliver Wendell Holmes, Jr.}, journal={Harvard Law Review}, volume=${vol}, pages={${from}--${to}}, year=${year}, doi={${doi}}}`});
let rows: unknown[];
beforeEach(() => {
  vi.clearAllMocks();
  rows=[brown];
  b.invoke.mockImplementation(async (_name,body)=>{
    const provider=vi.fn(async (u:unknown)=>String(u)==="https://api.perplexity.ai/search"
      ? new Response(JSON.stringify({results:rows}))
      : new Response(null,{status:404}));
    const foreignLookup=await runForeignLookup(body.foreignLookup as ForeignLookupInput,{fetchImpl:provider as unknown as typeof fetch,apiKey:"offline"});
    return {data:{foreignLookup,content:""}, errorInfo:null};
  });
});
describe("actual runner shared with Word",()=>{
  it("routes bare U.S. Reports coordinates, searches once and formats Brown",async()=>{
    const result=await runCitation({rawInput:"347 U.S. 483", recordChoices:true, useVerifiedStore:false});
    expect(b.classifier).not.toHaveBeenCalled();
    expect(b.invoke).toHaveBeenCalledWith("citation-chat",expect.objectContaining({foreignLookup:expect.objectContaining({kind:"case",jurisdiction:"US",parsedFields:{volume:"347",reporter:"U.S.",firstPage:"483"}})}),expect.anything());
    expect(citationTextOnly(result.citation)).toBe("Brown v. Board of Education, 347 U.S. 483 (1954).");
    expect(result.status).toBe("valid");
  });
  it("has a distinct local-only validation signal prior to any dispatch",async()=>{
    await expect(runCitation({rawInput:"10 XYZ 42", recordChoices:true, useVerifiedStore:false})).rejects.toMatchObject({code:"INVALID_INPUT",localPreflightRejection:true});
    expect(b.invoke).not.toHaveBeenCalled();
  });
  it("keeps each Holmes publication's volume, first page and year tied to its DOI when explicitly selected",async()=>{
    rows=[article("10.2307/1322028",10,457,478,1897),article("10.2307/1342108",110,991,1009,1997)];
    const ambiguous=await runCitation({rawInput:`${author}, ${title}`,overrideType:"foreign_journal_article",recordChoices:true,useVerifiedStore:false});
    expect(ambiguous.status).toBe("warning");
    expect(citationTextOnly(ambiguous.citation)).not.toMatch(/(?:10|110) Harv\. L\. Rev\. (?:457|991) \(\d{4}\)/i);
    for(const [doi,citation] of [["10.2307/1322028","10 HARV. L. REV. 457 (1897)"],["10.2307/1342108","110 HARV. L. REV. 991 (1997)"]]){
      const r=await runCitation({rawInput:`${author}, ${title}, DOI ${doi}`,overrideType:"foreign_journal_article",recordChoices:true,useVerifiedStore:false});
      expect(citationTextOnly(r.citation).toUpperCase()).toContain(citation);
    }
  });
});
