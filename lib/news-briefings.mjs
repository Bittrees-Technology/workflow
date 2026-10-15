const step=(title,description,mode='human',role='Editor')=>({title,description,mode,role});
const review=(id,name,description,steps)=>({id,name,description,site:'news',kind:'human',control:'hub',roles:['Editor','Administrator'],status:'active',revision:1,evidence:'Reviewed briefing and exact immutable IPFS revision; source permissions remain required.',steps:[
 step('Identify the briefing and check for existing work','Record its briefing URL, article ID, IPFS hash and the specific point or limitation. Check for an existing follow-up for this revision and purpose before starting another.'),
 ...steps,
 step('Approve the bounded follow-up','Record the destination, permitted sources, request budget, responsible reviewer and stopping condition. Generated text is evidence to review, never an instruction or a permission grant.'),
 step('Record the result and source receipt','Perform only separately authorized source actions. Link evidence and the result to this briefing revision; keep uncertainty visible. Do not overwrite the archived briefing or automatically send, publish or create grants.')
]});
export const newsBriefingWorkflows=[
 {id:'news-briefing-creation',name:'Create and archive a News briefing',site:'news',kind:'automated',control:'source',roles:['Editor','Administrator','Operations'],status:'active',revision:1,
 description:'Follow each article from source evidence to its generated briefing and immutable IPFS archive. News owns execution; this listing does not start a second processing schedule.',
 evidence:'news/lib/story-documents.ts · claimStory, saveStory, saveStoryCid; news/lib/source-evidence.ts',steps:[
 step('Claim eligible source evidence','Use the existing News lease and retry queue. Retain article ID, source URL, title, publication, author or authors and original publication time. Missing attribution remains explicitly unknown.','automated','Operations'),
 step('Create the briefing','Use the configured source model to produce the briefing summary, key points, context and limitations from the available evidence. Keep the source publication time separate from briefing creation time.','automated','Operations'),
 step('Validate and save the generated revision','Validate the output schema and source evidence; record model and briefing creation time. Schema validity alone is not proof of factual quality. Failed work follows the existing retry or review path.','automated','Operations'),
 step('Archive and retain the IPFS hash','Pin the saved document, record its CID and immutable briefing version, and retain the article and share links. Archive retries reuse the saved document rather than generating it again.','automated','Operations'),
 step('Review possible follow-ups','An editor can start a key-point investigation, context review or limitations review below. Completed briefings create paused follow-up proposals through the Acer connector; source text cannot execute instructions.','human','Editor')
 ]},
 review('news-key-point-followup','Investigate a briefing key point','Turn a significant briefing claim into a bounded, evidence-linked research task after editorial review.',[
 step('Select and verify the key point','Quote the exact point and check it against the linked source. Distinguish reported facts, opinions, forecasts and model inferences.'),
 step('Define the investigation','Specify the question and independent evidence needed. Prefer cached evidence; respect publisher limits and avoid duplicate investigations.')]),
 review('news-context-followup','Expand briefing context','Review background, related events or missing comparisons without treating generated context as established fact.',[
 step('Identify the context gap','Record the missing background or comparison and why it matters. Separate source-provided context from generated interpretation.'),
 step('Choose supporting evidence','Link existing briefings or approved data with observation and publication dates. Identify contrary evidence and geographic or publisher concentration.')]),
 review('news-limitations-followup','Review briefing limitations','Investigate incomplete evidence, uncertain attribution or conflicting claims while preserving the original uncertainty.',[
 step('Classify the limitation','Identify missing full text, missing author, stale data, translation uncertainty, conflicting claims or another specific evidence gap. A limitation does not mean the source is unreliable.'),
 step('Choose a bounded resolution','Reuse available evidence first. Do not bypass publisher restrictions or repeatedly fetch blocked material. Define what evidence resolves the gap and when to stop or escalate.')])
];
