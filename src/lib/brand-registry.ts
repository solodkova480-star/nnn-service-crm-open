/**
 * Единый реестр поддерживаемых марок. Каждая запись знает: каноническое имя,
 * алиасы (латиница, кириллица, частые опечатки) и под какими названиями марку
 * ищут внешние каталоги фильтров. Названия-модели ("Mustang", "Land Cruiser")
 * разворачиваются в марку + подсказку модели, чтобы поиск без техпаспорта
 * не упирался в неправильно заполненное поле.
 */

export type BrandRegion = "japan" | "korea" | "europe" | "usa" | "china" | "cis";

export type BrandDefinition = {
  /** Каноническое имя для интерфейса и запросов. */
  name: string;
  region: BrandRegion;
  /** Как марку называют люди: кириллица, транслит, опечатки. */
  aliases: string[];
  /** Под какими названиями марка встречается в каталогах фильтров. */
  catalogNames: string[];
  /** Название на самом деле является моделью этой марки. */
  impliedModel?: string;
};

const define = (
  name: string,
  region: BrandRegion,
  aliases: string[],
  catalogNames: string[] = [],
  impliedModel?: string,
): BrandDefinition => ({ name, region, aliases, catalogNames: [name.toUpperCase(), ...catalogNames], impliedModel });

export const BRAND_REGISTRY: BrandDefinition[] = [
  define("Toyota", "japan", ["ТОЙОТА", "TOIOTA", "TAYOTA"]),
  define("Lexus", "japan", ["ЛЕКСУС", "LEXSUS"]),
  define("Honda", "japan", ["ХОНДА", "KHONDA"]),
  define("Acura", "japan", ["АКУРА", "AKURA"]),
  define("Nissan", "japan", ["НИССАН", "NISAN"]),
  define("Infiniti", "japan", ["ИНФИНИТИ", "INFINITY", "INFINITY"]),
  define("Mazda", "japan", ["МАЗДА"]),
  define("Subaru", "japan", ["СУБАРУ", "SUBARY"]),
  define("Mitsubishi", "japan", ["МИЦУБИСИ", "МИТСУБИСИ", "MITSHUBISHI", "MITSUBISI", "MITSUBIShI"]),
  define("Suzuki", "japan", ["СУЗУКИ", "SUZUKY"]),
  define("Hyundai", "korea", ["ХЕНДАЙ", "ХЁНДЭ", "ХУНДАЙ", "KHENDAI", "HYNDAI", "HUNDAI"]),
  define("Kia", "korea", ["КИА", "KIA MOTORS"], ["KIA MOTORS"]),
  define("Genesis", "korea", ["ДЖЕНЕЗИС", "ГЕНЕЗИС"]),
  define("BMW", "europe", ["БМВ", "BMV"]),
  define("Mercedes-Benz", "europe", ["МЕРСЕДЕС", "МЕРС", "MERCEDES", "MERSEDES", "MERCEDES BENZ"], ["MERCEDES BENZ", "MERCEDES"]),
  define("Audi", "europe", ["АУДИ", "AUDY"]),
  define("Volkswagen", "europe", ["ФОЛЬКСВАГЕН", "VW", "VOLKSWAKEN", "VOLKSVAGEN", "FOLKSVAGEN"], ["VW", "VW VOLKSWAGEN"]),
  define("Skoda", "europe", ["ШКОДА", "SHKODA"]),
  define("Opel", "europe", ["ОПЕЛЬ"]),
  define("Porsche", "europe", ["ПОРШЕ", "PORCHE", "PORSHE"]),
  define("Land Rover", "europe", ["ЛЕНД РОВЕР", "ЛЭНД РОВЕР", "LANDROVER", "RANGE ROVER"], ["LAND ROVER"]),
  define("Volvo", "europe", ["ВОЛЬВО"]),
  define("Renault", "europe", ["РЕНО", "RENO"]),
  define("Peugeot", "europe", ["ПЕЖО", "PEZHO", "PEGEOT"]),
  // Китайские сборки европейских и американских марок (Dongfeng PSA, Changan PSA, GAC Fiat, Changan Ford Lincoln, Chery JLR, Jiangxi/Qingling Isuzu).
  define("Citroën", "europe", ["СИТРОЕН", "CITROEN", "CITROËN", "SITROEN"], ["CITROEN"]),
  define("DS", "europe", ["ДС", "DS AUTOMOBILES", "DS AUTOMOBILE"]),
  define("Fiat", "europe", ["ФИАТ"]),
  define("Jaguar", "europe", ["ЯГУАР", "JAGUAR"]),
  define("Lincoln", "usa", ["ЛИНКОЛЬН", "LINCOLN"]),
  define("Isuzu", "japan", ["ИСУЗУ", "ISUZU"]),
  define("Alfa Romeo", "europe", ["АЛЬФА РОМЕО", "ALFAROMEO", "ALFA ROMEO"], ["ALFA ROMEO"]),
  define("Ford", "usa", ["ФОРД"]),
  define("Chevrolet", "usa", ["ШЕВРОЛЕ", "ШЕВИ", "SHEVROLE", "CHEVROLE"]),
  define("Cadillac", "usa", ["КАДИЛЛАК", "КАДИЛАК", "CADILAC"]),
  define("Jeep", "usa", ["ДЖИП", "JEEP"]),
  define("Dodge", "usa", ["ДОДЖ"]),
  define("Changan", "china", ["ЧАНГАН", "ЧАНЪАН", "CHANGAN AUTO"]),
  define("Chery", "china", ["ЧЕРИ", "CHERI", "CHERRY"]),
  define("Exeed", "china", ["ЭКСИД", "EKSID"], ["EXEED", "EXEED CHERY"]),
  define("Omoda", "china", ["ОМОДА"]),
  define("Jetour", "china", ["ДЖЕТУР", "JETUR"]),
  define("Haval", "china", ["ХАВАЛ", "ХАВЕЙЛ", "KHAVAL"], ["HAVAL", "GWM HAVAL"]),
  define("Geely", "china", ["ДЖИЛИ", "ДЖЕЛИ", "DZHILI", "JILI"]),
  define("JAC", "china", ["ДЖАК", "DZHAK"]),
  define("BYD", "china", ["БИД", "BID"]),
  define("Lixiang", "china", ["ЛИСЯН", "ЛИ СЯН", "LI XIANG", "LIXIANG L7", "LI AUTO"], ["LIXIANG", "LI AUTO"]),
  // Китайские марки, которые едут в Казахстан и есть хотя бы в одном каталоге
  // фильтров (SCT / LYNX — проверено живьём 16.09.2026). Имя в каталоге —
  // в catalogNames, если отличается от марки в техпаспорте.
  define("Great Wall", "china", ["ГРЕЙТ ВОЛЛ", "ГРЕТ ВОЛЛ", "GREATWALL", "GWM", "GREAT WALL MOTOR"], ["GREAT WALL", "GWM"]),
  define("Tank", "china", ["ТАНК", "GWM TANK"]),
  define("Wey", "china", ["ВЕЙ", "GWM WEY"]),
  define("Ora", "china", ["ОРА", "GWM ORA"]),
  define("Zeekr", "china", ["ЗИКР", "ЗЕЕКР", "ЗИИКР"]),
  define("Lynk & Co", "china", ["ЛИНК КО", "ЛИНК ЭНД КО", "LYNK CO", "LYNK&CO", "LYNK AND CO", "LYNKCO"], ["LYNK & CO", "LYNK&CO", "LYNK CO"]),
  define("Dongfeng", "china", ["ДОНГФЕНГ", "ДУНФЭН", "ДУНФЕН", "DFM", "DONGFENG MOTOR"], ["DONGFENG (DFAC)", "DONGFENG"]),
  define("Voyah", "china", ["ВОЯ", "ВОЯХ", "ВОЙЯ"]),
  define("FAW", "china", ["ФАВ", "FAW BESTUNE", "FAW CAR", "FIRST AUTOMOBILE"], ["FAW"]),
  define("Bestune", "china", ["БЕСТУН", "БЕСТЬЮН", "BESTURN", "FAW BESTUNE", "FAW BESTURN"], ["BESTUNE"]),
  define("Hongqi", "china", ["ХУНЦИ", "ХОНГЧИ", "ХОНГКИ", "HONG QI", "FAW HONGQI"]),
  define("MG", "china", ["ЭМДЖИ", "MORRIS GARAGES", "MG MOTOR", "SAIC MG"]),
  define("Lifan", "china", ["ЛИФАН"]),
  define("BAIC", "china", ["БАИК", "БЭЙК", "BEIJING", "BEIJING AUTO", "BEIJING AUTOMOTIVE", "SENOVA"], ["BAIC", "BEIJING"]),
  define("Zotye", "china", ["ЗОТИ", "ЗОТЬЕ", "ЗОТАЙ"]),
  define("Brilliance", "china", ["БРИЛЛИАНС", "БРИЛЬЯНС", "ZHONGHUA"]),
  define("GAC", "china", ["ГАК", "TRUMPCHI", "GAC TRUMPCHI", "GAC MOTOR", "ТРАМПЧИ", "GAC GROUP"], ["GAC", "TRUMPCHI"]),
  define("Kaiyi", "china", ["КАЙИ", "КАИ", "COWIN", "КОВИН"]),
  define("Foton", "china", ["ФОТОН", "BEIQI FOTON"]),
  define("Livan", "china", ["ЛИВАН"]),
  define("Jaecoo", "china", ["ДЖАКУ", "ДЖЕЙКУ", "JAECO", "JAEKOO"]),
  define("Hawtai", "china", ["ХАВТАЙ", "HUATAI", "ХУАТАЙ"]),
  define("Haima", "china", ["ХАЙМА", "FAW HAIMA"], ["HAIMA(FAW)", "HAIMA FAW", "HAIMA"]),
  define("Belgee", "china", ["БЕЛДЖИ", "БЕЛДЖЕЕ"]),
  define("Deepal", "china", ["ДИПАЛ", "CHANGAN DEEPAL"]),
  define("Avatr", "china", ["АВАТР", "AVATAR"]),
  define("Lada", "cis", ["ЛАДА", "ВАЗ", "VAZ", "ZHIGULI", "ЖИГУЛИ"], ["LADA", "VAZ", "LADA VAZ", "LADA SHIGULI"]),
  // Отечественные марки, которые менеджер пишет кириллицей, как в техпаспорте.
  // Каталог (SCT) держит их латиницей, и «УАЗ» марку не находил вовсе.
  define("UAZ", "cis", ["УАЗ", "UAZ"]),
  define("GAZ", "cis", ["ГАЗ", "GAZ"]),
  define("Moskvich", "cis", ["МОСКВИЧ", "АЗЛК", "MOSKVITCH", "MOSKWITSCH", "AZLK"], ["MOSKVICH"]),
  // Корейская марка: в SCT она записана раздельно — «SSANG YONG», а слитное
  // «SsangYong» не совпадало ни с одним брендом, и вся марка (Kyron, Actyon,
  // Rexton) уходила мимо. С 2023 года марка называется KG Mobility — в
  // каталоге это отдельный бренд с новыми моделями.
  define("SsangYong", "korea", ["ССАНГЙОНГ", "ССАНГ ЙОНГ", "САНГЙОНГ", "САНГ ЙОНГ", "SSANG YONG", "SANGYONG", "SANG YONG", "SSANGYONG MOTOR", "KG MOBILITY", "KGM", "КГ МОБИЛИТИ"], ["SSANG YONG", "KG MOBILITY"]),
  // Названия-модели, которые часто пишут вместо марки.
  define("Ford", "usa", ["МУСТАНГ", "MUSTANG"], [], "Mustang"),
  define("Toyota", "japan", ["ЛЕНД КРУЗЕР", "ЛАНД КРУЗЕР", "LAND CRUISER", "LANDCRUISER", "LAND CRUSER"], [], "Land Cruiser"),
];

const normalizeInput = (value: string) => value
  .toUpperCase()
  .replace(/[^A-ZА-ЯЁ0-9]+/gu, " ")
  .trim()
  .replace(/\s+/g, " ");

export type ResolvedBrand = {
  make: string;
  region: BrandRegion;
  catalogNames: string[];
  impliedModel?: string;
};

/**
 * Превращает пользовательский ввод марки в каноническое имя и список названий
 * для каталогов. Неизвестная марка не отбрасывается: подбор пробует её как есть.
 */
export function resolveBrand(input: string | undefined): ResolvedBrand | null {
  const normalized = normalizeInput(input ?? "");
  if (!normalized) return null;
  for (const brand of BRAND_REGISTRY) {
    const names = [brand.name, ...brand.aliases, ...brand.catalogNames].map(normalizeInput);
    if (names.includes(normalized)) {
      return { make: brand.name, region: brand.region, catalogNames: brand.catalogNames, impliedModel: brand.impliedModel };
    }
  }
  return null;
}

/** Список канонических марок для выпадающего списка (без дублей моделей-алиасов). */
export const SUPPORTED_BRANDS: string[] = [...new Set(
  BRAND_REGISTRY.filter((brand) => !brand.impliedModel).map((brand) => brand.name),
)].sort((left, right) => left.localeCompare(right, "ru"));

/**
 * Алиасы для адаптеров каталогов: отдаёт нормализованные варианты названия
 * марки, под которыми её публикуют внешние каталоги фильтров.
 */
export function catalogMakeAliases(make: string | undefined): string[] {
  const resolved = resolveBrand(make);
  if (!resolved) {
    const normalized = normalizeInput(make ?? "");
    return normalized ? [normalized] : [];
  }
  return [...new Set([normalizeInput(resolved.make), ...resolved.catalogNames.map(normalizeInput)])];
}
