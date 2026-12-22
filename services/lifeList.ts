/**
 * The life list as a naturalist's collection rather than a table: every distinct species an explorer
 * has recorded, numbered in the order it was found, with the date, place and season of that first
 * meeting and the group of life it belongs to. Built entirely from posts already stored, so no data
 * migration is needed and nothing is lost when an older post lacks a field.
 */
import type { GlyphName } from '../components/Glyph';

export type LifeGroup = 'Birds' | 'Plants' | 'Insects' | 'Fungi' | 'Mammals' | 'Reptiles & amphibians' | 'Water life' | 'Other life';

export const GROUP_GLYPH: Record<LifeGroup, GlyphName> = {
  'Birds': 'bird', 'Plants': 'leaf', 'Insects': 'insect', 'Fungi': 'mushroom', 'Mammals': 'paw',
  'Reptiles & amphibians': 'frog', 'Water life': 'fish', 'Other life': 'shell',
};

export interface LifeEntry {
  /** Discovery number: 1 is the first species ever recorded */
  no: number;
  name: string;
  scientific?: string;
  firstMs: number;
  place?: string;
  season?: string;
  group: LifeGroup;
  count: number;
  thumb?: string;
  postId: string;
}

/**
 * Scientific names, for sightings labelled only in Latin ("Gazella bennettii"): family and order
 * endings, then common genera. Matched against whole words, before the everyday names.
 * Kept the same in services/lifeList.ts and server/seo.js.
 */
const LATIN: [LifeGroup, RegExp][] = [
  ['Fungi', /\b(agaricales|polyporales|boletales|russulales|fungi|amanita|boletus|agaricus|cantharellus|morchella|russula|lactarius|cortinarius|mycena|ganoderma|trametes|pleurotus|coprinus|coprinellus|marasmius|termitomyces|lycoperdon|laetiporus|auricularia|schizophyllum|hygrocybe|xylaria|cladonia|xanthoria|parmelia|usnea|physarum|fuligo)\b/i],
  ['Birds', /\b(aves|passeriformes|(?:accipitr|anser|apod|bucerot|caprimulg|charadri|ciconi|columb|coraci|cucul|falcon|gall|gru|otid|pelecan|phoenicopter|pic|podiciped|procellari|psittac|pteroclid|sphenisc|strig|sul|trogon)iformes|accipiter|acridotheres|acrocephalus|actitis|aegithina|aegypius|aethopyga|alauda|alcedo|amandava|amaurornis|ammomanes|ammoperdix|anas|anastomus|anhinga|anser|anthus|antigone|apus|aquila|ara|ardea|ardeola|ardeotis|argya|artamus|asio|athene|aythya|bostrychia|branta|bubo|bubulcus|burhinus|buteo|butorides|cacatua|calidris|caprimulgus|carduelis|carpodacus|cathartes|centropus|cercomela|ceryle|chalcophaps|charadrius|chloropsis|chrysocolaptes|chrysomma|ciconia|cinnyris|circaetus|circus|cisticola|clamator|clanga|columba|copsychus|coracias|coracina|coragyps|corvus|coturnix|cuculus|curruca|cyanistes|cyanocitta|cygnus|cyornis|dendrocitta|dendrocopos|dendrocygna|dicaeum|dicrurus|dinopium|ducula|egretta|elanus|emberiza|eremopterix|erithacus|esacus|estrilda|eudynamys|eumyias|euodice|eurystomus|falco|ficedula|francolinus|fringilla|fulica|galerida|gallinago|gallinula|gallus|gelochelidon|geokichla|glareola|glaucidium|gracupica|grus|gyps|haematopus|halcyon|haliaeetus|haliastur|harpactes|hieraaetus|himantopus|hirundo|hydrophasianus|hypothymis|ketupa|lanius|larus|leiothrix|leptocoma|leptoptilos|lonchura|lophura|luscinia|machlolophus|megaceryle|merops|mesophoyx|metopidius|microcarbo|milvus|mirafra|monticola|motacilla|muscicapa|mycteria|myophonus|neophron|nisaetus|numenius|numida|nycticorax|ocyceros|oenanthe|oriolus|ortygornis|orthotomus|otus|pandion|pardirallus|parus|passer|pavo|pelargopsis|pelecanus|perdicula|pericrocotus|phalacrocorax|phasianus|phoenicopterus|phoenicurus|phylloscopus|pica|picus|pitta|platalea|plegadis|ploceus|pluvialis|podiceps|porphyrio|porzana|prinia|psarisomus|psilopogon|psittacula|pterocles|ptyonoprogne|pycnonotus|rallus|rhipidura|rostratula|rusticola|saxicola|saxicoloides|setophaga|sitta|spatula|spheniscus|spilopelia|spilornis|sterna|streptopelia|strix|struthio|sturnia|sturnus|sylvia|tachybaptus|tadorna|tephrodornis|terpsiphone|threskiornis|tockus|tragopan|treron|tringa|troglodytes|turdoides|turdus|turnix|tyto|upupa|urocissa|vanellus|vultur|yungipicus|zoothera|zosterops)\b/i],
  ['Insects', /\b(insecta|arachnida|araneae|lepidoptera|coleoptera|odonata|hymenoptera|diptera|hemiptera|orthoptera|mantodea|nymphalidae|papilionidae|pieridae|lycaenidae|hesperiidae|apis|bombus|xylocopa|amegilla|vespa|vespula|polistes|ropalidia|camponotus|formica|lasius|oecophylla|solenopsis|papilio|graphium|pachliopta|troides|danaus|euploea|tirumala|parantica|junonia|hypolimnas|vanessa|aglais|neptis|euthalia|ypthima|mycalesis|melanitis|catopsilia|eurema|delias|pieris|belenois|cepora|colotis|zizina|zizeeria|chilades|actias|attacus|antheraea|macroglossum|daphnis|coccinella|harmonia|cheilomenes|oryctes|lucanus|orthetrum|pantala|crocothemis|trithemis|brachythemis|diplacodes|ceriagrion|ischnura|agriocnemis|libellula|anax|mantis|hierodula|schistocerca|gryllus|musca|eristalis|episyrphus|aedes|culex|anopheles|dysdercus|argiope|nephila|trichonephila|araneus|neoscona|gasteracantha|latrodectus|heteropoda|plexippus|hersilia|scolopendra|heterometrus|buthus)\b/i],
  ['Mammals', /\b(mammalia|carnivora|primates|rodentia|chiroptera|cetacea|artiodactyla|canis|vulpes|cuon|lycaon|felis|panthera|prionailurus|lynx|caracal|acinonyx|puma|leopardus|neofelis|ursus|melursus|helarctos|ailurus|ailuropoda|lutra|lutrogale|aonyx|enhydra|martes|mustela|meles|mellivora|herpestes|urva|suricata|viverra|viverricula|paradoxurus|hyaena|crocuta|gazella|antilope|boselaphus|tetracerus|axis|cervus|rusa|muntiacus|moschus|odocoileus|capreolus|alces|rangifer|bos|bubalus|bison|syncerus|capra|ovis|hemitragus|nilgiritragus|naemorhedus|capricornis|oryx|connochaetes|aepyceros|giraffa|sus|phacochoerus|equus|rhinoceros|ceratotherium|diceros|hippopotamus|elephas|loxodonta|camelus|macaca|semnopithecus|trachypithecus|papio|gorilla|pan troglodytes|pongo|hoolock|hylobates|loris|lemur|ratufa|funambulus|sciurus|tamias|callosciurus|petaurista|marmota|rattus|mus|bandicota|tatera|meriones|hystrix|castor|lepus|oryctolagus|ochotona|erinaceus|hemiechinus|paraechinus|suncus|sorex|talpa|pteropus|rousettus|cynopterus|pipistrellus|myotis|rhinolophus|manis|physeter|balaenoptera|megaptera|orcinus|tursiops|delphinus|stenella|sousa|platanista|orcaella|phocoena|dugong|trichechus|phoca|zalophus|mirounga|macropus|osphranter|phascolarctos|didelphis|procyon|mephitis)\b/i],
  ['Reptiles & amphibians', /\b(reptilia|amphibia|squamata|testudines|crocodylia|anura|calotes|sitana|psammophilus|draco|laudakia|trapelus|uromastyx|saara|hemidactylus|cnemaspis|cyrtodactylus|eutropis|lygosoma|varanus|chamaeleo|iguana|anolis|lacerta|podarcis|naja|ophiophagus|bungarus|daboia|echis|craspedocephalus|trimeresurus|vipera|crotalus|python|eryx|ptyas|coelognathus|lycodon|oligodon|ahaetulla|dendrelaphis|fowlea|xenochrophis|natrix|boiga|geochelone|lissemys|melanochelys|pangshura|batagur|nilssonia|chelonia|lepidochelys|eretmochelys|caretta|testudo|trachemys|crocodylus|gavialis|alligator|caiman|duttaphrynus|bufo|rana|hoplobatrachus|euphlyctis|sphaerotheca|fejervarya|minervarya|polypedates|rhacophorus|raorchestes|indirana|nyctibatrachus|microhyla|uperodon|hyla|triturus|salamandra|tylototriton|ambystoma)\b/i],
  ['Water life', /\b(actinopterygii|chondrichthyes|cnidaria|echinodermata|labeo|catla|cirrhinus|cyprinus|puntius|pethia|tor|channa|clarias|wallago|oreochromis|poecilia|gambusia|danio|salmo|oncorhynchus|anguilla|periophthalmus|boleophthalmus|amphiprion|hippocampus|pterois|rhincodon|carcharodon|sphyrna|manta|mobula|uca|austruca|ocypode|scylla|coenobita|acropora|porites|heteractis|physalia|aurelia|chrysaora|velella|octopus|sepia|asterias|linckia|diadema)\b/i],
  ['Plants', /\b(plantae|\w{2,}aceae|acacia|vachellia|senegalia|albizia|prosopis|neltuma|ficus|azadirachta|mangifera|butea|bombax|cassia|senna|delonix|dalbergia|tectona|shorea|terminalia|syzygium|aegle|ziziphus|salvadora|capparis|calotropis|leptadenia|tecomella|tamarindus|bauhinia|plumeria|nerium|jasminum|hibiscus|bougainvillea|lantana|tridax|parthenium|ageratum|datura|solanum|ocimum|nelumbo|nymphaea|ipomoea|clitoria|mimosa|quercus|acer|pinus|cedrus|abies|picea|betula|fagus|salix|populus|ulmus|fraxinus|prunus|rosa|rubus|rhododendron|primula|gentiana|impatiens|begonia|dendrobium|bulbophyllum|vanda|orchis|ophrys|bambusa|phoenix dactylifera|cocos|borassus|cynodon|saccharum|cenchrus|typha|phragmites|cyperus|opuntia|euphorbia|aloe|agave|taraxacum|bellis|helianthus|trifolium|papaver|tulipa|narcissus|viola|digitalis|urtica|drosera|nepenthes|pteris|adiantum|polytrichum|sphagnum|marchantia)\b/i],
];

const RX: [LifeGroup, RegExp][] = [
  ['Fungi', /(mushroom|fung|toadstool|amanita|bolete|chanterelle|morel|agaric|russula|lactarius|cortinarius|polypore|puffball|mycena|psilocybe|galerina|lepiota|coprinus|pleurotus|bracket|lichen|mould|mold)/i],
  ['Birds', /(bird|sparrow|robin|crow|raven|jay|finch|warbler|thrush|owl|hawk|eagle|kite|falcon|kestrel|heron|egret|stork|crane|duck|goose|swan|gull|tern|pigeon|dove|parrot|parakeet|myna|starling|bulbul|kingfisher|roller|hoopoe|bee-eater|drongo|swallow|swift|martin|wren|tit\b|chickadee|woodpecker|barbet|cuckoo|koel|peacock|peafowl|pheasant|partridge|quail|sandpiper|plover|lapwing|cormorant|pelican|flamingo|ibis|vulture|magpie|oriole|sunbird|hummingbird|weaver|munia|lark|pipit|wagtail|shrike|babbler|minivet|prinia|tailorbird|flycatcher|redstart|chat\b|wheatear|nuthatch|treecreeper|grebe|coot|moorhen|rail\b|bittern|darter|coucal|hornbill|shikra|harrier|buzzard|osprey|francolin|junglefowl|fowl|rosefinch|iora|white-eye|bushchat|stonechat|robin|kite|jacana|stilt|avocet|curlew|godwit|snipe|loon|puffin|albatross|petrel|shearwater|frigatebird|booby|gannet|sandgrouse|nightjar|frogmouth|trogon|toucan|tanager|cardinal|grosbeak|bunting|sparrow|blackbird|bluebird|mockingbird|catbird|vireo|kinglet|phoebe|pewee|kingbird|aves|passer|corvus|columba|turdus|centropus|accipiter|milvus|halcyon|ardea|egretta)/i],
  ['Insects', /(insect|butterfly|moth|bee\b|bees\b|bumblebee|honeybee|wasp|hornet|ant\b|ants\b|beetle|ladybird|ladybug|dragonfly|damselfly|grasshopper|cricket|locust|mantis|cicada|bug\b|aphid|fly\b|hoverfly|mosquito|termite|caterpillar|lepidoptera|coleoptera|odonata|hymenoptera|spider|arachnid|scorpion|centipede|millipede|tick\b|mite\b)/i],
  ['Mammals', /(mammal|squirrel|chipmunk|mouse|rat\b|vole|shrew|bat\b|bats\b|fox|wolf|jackal|dog\b|deer|antelope|gazelle|elk|moose|boar|pig\b|monkey|macaque|langur|ape|gorilla|chimp|orangutan|lemur|bear|tiger|lion|leopard|cheetah|cat\b|lynx|otter|badger|weasel|mongoose|hedgehog|rabbit|hare|elephant|rhino|hippo|giraffe|zebra|horse|cow\b|buffalo|bison|goat|sheep|ibex|camel|whale|dolphin|seal\b|sea lion|porpoise|kangaroo|wallaby|koala|possum|opossum|raccoon|skunk|beaver|porcupine|pangolin|civet|hyena|mammalia)/i],
  ['Reptiles & amphibians', /(reptile|lizard|gecko|skink|monitor|iguana|chameleon|snake|cobra|python|viper|krait|rat snake|boa|turtle|tortoise|terrapin|crocodile|alligator|gharial|frog|toad|newt|salamander|caecilian|amphibia|reptilia)/i],
  ['Water life', /(fish|carp|trout|salmon|perch|bass\b|catfish|eel|shark|ray\b|stingray|goby|minnow|guppy|koi|crab|shrimp|prawn|lobster|barnacle|jellyfish|anemone|coral|starfish|sea star|urchin|octopus|squid|cuttlefish|plankton|tadpole)/i],
  ['Plants', /(plant|tree|flower|shrub|herb|grass|fern|moss|liverwort|orchid|lily|rose|daisy|sunflower|lotus|water lily|cactus|succulent|palm|pine|fir|spruce|cedar|oak|maple|banyan|peepal|fig|neem|mango|acacia|eucalyptus|bamboo|vine|creeper|ivy|weed|clover|dandelion|poppy|tulip|jasmine|hibiscus|marigold|bougainvillea|lantana|thistle|sedge|reed|rush|algae|seaweed|leaf|leaves|blossom|bloom|seed|fruit|berry|flora|plantae|ficus|quercus|acer|pinus)/i],
  ['Other life', /(snail|slug|mollus|clam|mussel|oyster|worm|earthworm|leech|sponge)/i],
];

const groupFromText = (t: string): LifeGroup | null => {
  if (!t) return null;
  for (const [g, rx] of LATIN) if (rx.test(t)) return g;
  for (const [g, rx] of RX) if (rx.test(t)) return g;
  return null;
};

/**
 * Which group of life a sighting belongs to. Its own name decides, then its scientific name, then the
 * guide's record; what else is in view, and tags ("#birds" on a tree with a nest), only when those say nothing.
 */
export const groupOf = (p: any): LifeGroup => {
  if (p?.aiFlags?.fungi) return 'Fungi';
  const labels = ((p?.labels || []) as any[]).map(l => String(l || '').trim()).filter(Boolean);
  const ids = (p?.aiIdentifications || p?.items?.[0]?.aiIdentifications || []) as any[];
  const same = ids.find(i => [i?.commonName, i?.scientificName].some(n => n && String(n).toLowerCase() === (labels[0] || '').toLowerCase()));
  const words = [labels[0], same?.scientificName, same?.commonName, ...labels.slice(1), ...ids.flatMap(i => [i?.scientificName, i?.commonName]), (p?.tags || []).join(' ').replace(/#/g, ' ')];
  for (const w of words) { const g = groupFromText(String(w || '')); if (g) return g; }
  return 'Other life';
};

const SOUTH_ASIA_TZ = /^Asia\/(Kolkata|Calcutta|Colombo|Dhaka|Kathmandu|Katmandu|Karachi|Thimphu)$/;
const deviceInSouthAsia = (() => {
  try { return SOUTH_ASIA_TZ.test(Intl.DateTimeFormat().resolvedOptions().timeZone || ''); } catch { return false; }
})();

/**
 * The season of a date where it was seen. South Asia (where most explorers are) has its own four:
 * winter (Dec–Feb), summer (Mar–May), monsoon (Jun–Sep) and post-monsoon (Oct–Nov). Elsewhere the
 * meteorological seasons, flipped for the southern hemisphere. With no coordinates, the device's
 * time zone decides.
 */
export const seasonOf = (ms: number, lat?: number | null, lng?: number | null): string => {
  const m = new Date(ms).getMonth();
  const southAsia = typeof lat === 'number' && typeof lng === 'number'
    ? lat >= 5 && lat <= 37 && lng >= 60 && lng <= 98
    : (typeof lat !== 'number' && deviceInSouthAsia);
  if (southAsia) {
    const s = ['winter', 'winter', 'summer', 'summer', 'summer', 'monsoon', 'monsoon', 'monsoon', 'monsoon', 'post-monsoon', 'post-monsoon', 'winter'][m];
    return [2, 5, 9, 11].includes(m) ? `early ${s}` : s;
  }
  const north = ['winter', 'winter', 'spring', 'spring', 'spring', 'summer', 'summer', 'summer', 'autumn', 'autumn', 'autumn', 'winter'];
  const flip: Record<string, string> = { winter: 'summer', summer: 'winter', spring: 'autumn', autumn: 'spring' };
  const s = north[m];
  const season = typeof lat === 'number' && lat < 0 ? flip[s] : s;
  // First month of each season (Mar, Jun, Sep, Dec) reads as "early"
  return m % 3 === 2 ? `early ${season}` : season;
};

export const toMs = (t: any): number => t?.toMillis ? t.toMillis() : (typeof t?.seconds === 'number' ? t.seconds * 1000 : (typeof t === 'number' ? t : 0));

const IGNORE = /^(unknown|nature|unidentified|observation|captured|uploaded|sighting)/i;
/**
 * People and pets are not wild sightings: they never join a life list or its count (kept in step
 * with server/userStats.js NOT_WILD).
 */
export const NOT_WILD = /^(the )?(homo sapiens|humans?|person|people|man|woman|child|children|canis (lupus )?familiaris|domestic dog|dogs?|pupp(y|ies)|felis (silvestris )?catus|domestic cat|cats?|kittens?)$/i;

/** "14 Mar 2026" in the explorer's locale, like a field-notebook entry. */
export const fieldDate = (ms: number) => ms ? new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';

export const buildLifeList = (posts: any[]): LifeEntry[] => {
  const map = new Map<string, LifeEntry>();
  const sorted = [...posts].sort((a, b) => toMs(a.timestamp) - toMs(b.timestamp));
  let no = 0;
  for (const p of sorted) {
    const name = (p.labels?.[0] || '').trim();
    if (!name || IGNORE.test(name) || NOT_WILD.test(name)) continue;
    const key = name.toLowerCase();
    const e = map.get(key);
    if (e) { e.count++; continue; }
    const ms = toMs(p.timestamp);
    const lat = p.rawLocation?.lat ?? p.items?.[0]?.rawLocation?.lat;
    const lng = p.rawLocation?.lng ?? p.items?.[0]?.rawLocation?.lng;
    const sci = (p.labels?.[1] && /^[A-Z][a-z]+ [a-z]+/.test(p.labels[1])) ? p.labels[1]
      : (p.aiIdentifications?.[0]?.scientificName || p.items?.[0]?.aiIdentifications?.[0]?.scientificName);
    map.set(key, {
      no: ++no, name, scientific: sci || undefined, firstMs: ms,
      place: p.showLocation !== false && p.locationArea ? p.locationArea : undefined,
      season: ms ? seasonOf(ms, lat, lng) : undefined,
      group: groupOf(p), count: 1, thumb: p.thumbSmallUrl || p.thumbnailUrl || p.imageUrl, postId: p.id,
    });
  }
  return [...map.values()];
};

export const MILESTONES = [10, 25, 50, 100, 250, 500];

/** The milestone a discovery number reaches, if any ("Your 25th"). */
export const milestoneAt = (no: number) => MILESTONES.includes(no) ? no : null;

export const ordinal = (n: number) => {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

/** Does this explorer already have this species on their list? */
export const isOnList = (entries: { name: string }[], name?: string | null) =>
  !!name && entries.some(e => e.name.toLowerCase() === name.trim().toLowerCase());

/** Kinds of life in the order every chip row and drawer lists them. */
export const GROUP_ORDER: LifeGroup[] = ['Birds', 'Plants', 'Insects', 'Fungi', 'Mammals', 'Reptiles & amphibians', 'Water life', 'Other life'];

/**
 * One true count, as the server keeps it (server/userStats.js): sightings are public posts,
 * species are distinct life-list names among them.
 */
export const lifeStats = (posts: any[]): { species: number; sightings: number } => {
  const pub = (posts || []).filter(p => p && p.isPublic === true);
  return { species: buildLifeList(pub).length, sightings: pub.length };
};

/**
 * A profile's counts, only once the server has reconciled them (stats.reconciledAt).
 * Before that the numbers may be wrong, so callers show none.
 */
export const reconciledStats = (profile: any): { species: number; sightings: number } | null => {
  const st = profile?.stats;
  if (!st || !st.reconciledAt || typeof st.species !== 'number' || typeof st.sightings !== 'number') return null;
  return { species: st.species, sightings: st.sightings };
};

const BINOMIAL = /^[A-Z][a-z]+ [a-z]+(?: [a-z]+)?$/;
// "Brahminy starling" is shaped like a Latin name; its second word doesn't end like one
const LATIN_ENDING = /^\S+ \S*(?:us|a|um|is|ae|i|ens|ans|os|ix|ax|or|e)$/;

/**
 * The name to lead with and the Latin to put underneath. A sighting labelled only with its
 * scientific name leads with the guide's common name when there is one.
 */
export const namesOf = (p: any): { common: string; latin?: string } => {
  const labels: string[] = (p?.labels || []).map((l: any) => String(l || '').trim()).filter(Boolean);
  const ids: any[] = p?.aiIdentifications || p?.items?.[0]?.aiIdentifications || [];
  const first = labels[0] || '';
  // Labels written as "Orthotomus sutorius (Common Tailorbird)" or "Common Tailorbird (Orthotomus sutorius)"
  const paren = /^(.+?)\s*\((.+)\)$/.exec(first);
  if (paren) {
    const [a, b] = [paren[1].trim(), paren[2].trim()];
    if (BINOMIAL.test(a) && !BINOMIAL.test(b)) return { common: b, latin: a };
    if (BINOMIAL.test(b) && !BINOMIAL.test(a)) return { common: a, latin: b };
  }
  const sciFromIds = ids.find(i => i?.scientificName)?.scientificName as string | undefined;
  if (labels[1] && BINOMIAL.test(first) && !LATIN_ENDING.test(first) && BINOMIAL.test(labels[1]) && LATIN_ENDING.test(labels[1])) return { common: first, latin: labels[1] };
  if (first && BINOMIAL.test(first)) {
    const match = ids.find(i => i?.commonName && String(i.scientificName || '').trim().toLowerCase() === first.toLowerCase());
    if (match?.commonName && match.commonName.trim().toLowerCase() !== first.toLowerCase()) return { common: match.commonName.trim(), latin: first };
    // The guide's own words often open with the common name: "A Blackish Rail is observed…"
    const prose = String(p?.behavior || p?.aiInsight || p?.items?.[0]?.aiInsight || '');
    const named = /^(?:An?|The)\s+([A-Z][a-z'-]+(?:\s[A-Z][a-z'-]+){1,3})\s+(?:is|are|was|were|has|perches|sits|stands|feeds|forages|rests|flies|calls|sings)\b/.exec(prose.trim());
    if (named) return { common: named[1], latin: first };
    return { common: first };
  }
  const latin = labels[1] && BINOMIAL.test(labels[1]) ? labels[1] : (sciFromIds && sciFromIds.trim().toLowerCase() !== first.toLowerCase() ? sciFromIds.trim() : undefined);
  return { common: first, latin };
};
