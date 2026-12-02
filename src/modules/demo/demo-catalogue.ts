import { AppError } from "../../shared/errors/app-error";

/** One product in a demo catalogue. Prices are in minor units of the store's currency. */
export interface DemoCatalogueProduct {
  /** Stable key. Changing a product's details keeps its key, so it's updated, not duplicated. */
  key: string;
  title: string;
  description: string;
  priceMinor: number;
  /** What the vendor paid, for margin figures. Optional. */
  costMinor?: number;
  weightGrams: number;
  category: string;
  stock: number;
  images: string[];
  /** How often it sells compared with the rest, 1 to 10. Shapes the generated history. */
  popularity?: number;
}

export interface DemoCatalogue {
  storeName?: string;
  storeDescription?: string;
  city?: string;
  logo?: string;
  coverImage?: string;
  products: DemoCatalogueProduct[];
}

/**
 * Used until the real listings arrive. No images yet: the client is supplying
 * product photos, and the app shows its placeholder until they're added.
 */
export const DEFAULT_DEMO_CATALOGUE: DemoCatalogue = {
  storeDescription: "Fresh West African foodstuff, packed to order and delivered across the UK.",
  city: "London",
  products: [
    { key: "egusi-1kg", title: "Ground Egusi 1kg", description: "Finely ground melon seeds for egusi soup.", priceMinor: 1199, costMinor: 720, weightGrams: 1000, category: "Grains & Seeds", stock: 64, images: [], popularity: 9 },
    { key: "garri-yellow-2kg", title: "Yellow Garri 2kg", description: "Crisp, sour garri from Delta State.", priceMinor: 849, costMinor: 480, weightGrams: 2000, category: "Flours & Swallow", stock: 120, images: [], popularity: 10 },
    { key: "pounded-yam-flour-1-8kg", title: "Pounded Yam Flour 1.8kg", description: "Smooth pounded yam in minutes.", priceMinor: 1099, costMinor: 650, weightGrams: 1800, category: "Flours & Swallow", stock: 80, images: [], popularity: 8 },
    { key: "palm-oil-1l", title: "Red Palm Oil 1L", description: "Unrefined palm oil with a deep red colour.", priceMinor: 799, costMinor: 430, weightGrams: 950, category: "Oils", stock: 90, images: [], popularity: 9 },
    { key: "stockfish-cuts-500g", title: "Stockfish Cuts 500g", description: "Air-dried cod, cut and ready to soak.", priceMinor: 2499, costMinor: 1600, weightGrams: 500, category: "Fish & Seafood", stock: 30, images: [], popularity: 6 },
    { key: "dried-crayfish-250g", title: "Ground Crayfish 250g", description: "Smoky ground crayfish for soups and stews.", priceMinor: 699, costMinor: 380, weightGrams: 250, category: "Fish & Seafood", stock: 75, images: [], popularity: 8 },
    { key: "ofada-rice-2kg", title: "Ofada Rice 2kg", description: "Locally grown Nigerian rice with a rich aroma.", priceMinor: 1399, costMinor: 850, weightGrams: 2000, category: "Rice & Grains", stock: 50, images: [], popularity: 6 },
    { key: "jollof-seasoning", title: "Jollof Seasoning Mix 100g", description: "Our house blend for party jollof.", priceMinor: 399, costMinor: 150, weightGrams: 100, category: "Spices & Seasoning", stock: 140, images: [], popularity: 7 },
    { key: "suya-spice", title: "Suya Spice (Yaji) 100g", description: "Peanut and chilli spice for grilled meat.", priceMinor: 449, costMinor: 170, weightGrams: 100, category: "Spices & Seasoning", stock: 110, images: [], popularity: 6 },
    { key: "iru-locust-beans", title: "Iru (Locust Beans) 150g", description: "Fermented locust beans for ayamase and ogbono.", priceMinor: 549, costMinor: 260, weightGrams: 150, category: "Spices & Seasoning", stock: 8, images: [], popularity: 5 },
    { key: "plantain-chips", title: "Plantain Chips 6 pack", description: "Lightly salted, crunchy plantain chips.", priceMinor: 599, costMinor: 300, weightGrams: 420, category: "Snacks", stock: 70, images: [], popularity: 7 },
    { key: "chin-chin", title: "Chin Chin 400g", description: "Sweet fried pastry bites, made in small batches.", priceMinor: 499, costMinor: 210, weightGrams: 400, category: "Snacks", stock: 60, images: [], popularity: 5 },
    { key: "honey-beans-2kg", title: "Honey Beans (Oloyin) 2kg", description: "Sweet brown beans for ewa agoyin and moi moi.", priceMinor: 1149, costMinor: 690, weightGrams: 2000, category: "Beans & Pulses", stock: 45, images: [], popularity: 6 },
    { key: "ogbono-500g", title: "Ground Ogbono 500g", description: "Wild mango seed for a smooth, drawy soup.", priceMinor: 1599, costMinor: 1000, weightGrams: 500, category: "Grains & Seeds", stock: 6, images: [], popularity: 5 },
    { key: "shito-sauce", title: "Shito Pepper Sauce 300g", description: "Ghanaian black pepper sauce with dried fish.", priceMinor: 749, costMinor: 380, weightGrams: 300, category: "Sauces", stock: 55, images: [], popularity: 4 },
    { key: "zobo-leaves", title: "Dried Zobo Leaves 200g", description: "Hibiscus petals for a chilled zobo drink.", priceMinor: 449, costMinor: 190, weightGrams: 200, category: "Drinks", stock: 85, images: [], popularity: 4 },
  ],
};

const KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Checks a catalogue before it's saved. Every problem is reported at once. */
export function validateDemoCatalogue(input: unknown): DemoCatalogue {
  const problems: string[] = [];
  const raw = (input ?? {}) as Partial<DemoCatalogue>;
  if (!Array.isArray(raw.products) || raw.products.length === 0) {
    throw new AppError("The catalogue needs at least one product.", 400, undefined, "DEMO_CATALOGUE_INVALID");
  }
  if (raw.products.length > 200) problems.push("A catalogue can hold up to 200 products.");
  const keys = new Set<string>();
  raw.products.forEach((product, index) => {
    const at = `Product ${index + 1}`;
    if (typeof product?.key !== "string" || !KEY_PATTERN.test(product.key)) problems.push(`${at}: key must be lower-case letters, numbers and dashes.`);
    else if (keys.has(product.key)) problems.push(`${at}: key "${product.key}" is used twice.`);
    else keys.add(product.key);
    if (typeof product?.title !== "string" || !product.title.trim()) problems.push(`${at}: title is required.`);
    if (!Number.isInteger(product?.priceMinor) || product.priceMinor <= 0) problems.push(`${at}: priceMinor must be a whole number above 0.`);
    if (product?.costMinor !== undefined && (!Number.isInteger(product.costMinor) || product.costMinor < 0)) problems.push(`${at}: costMinor must be a whole number.`);
    if (!Number.isInteger(product?.weightGrams) || product.weightGrams <= 0) problems.push(`${at}: weightGrams must be a whole number above 0.`);
    if (!Number.isInteger(product?.stock) || product.stock < 0) problems.push(`${at}: stock must be a whole number.`);
    if (typeof product?.category !== "string" || !product.category.trim()) problems.push(`${at}: category is required.`);
    if (!Array.isArray(product?.images) || product.images.some((url) => typeof url !== "string" || !/^https:\/\//.test(url))) problems.push(`${at}: images must be https links.`);
    if (product?.popularity !== undefined && (!Number.isInteger(product.popularity) || product.popularity < 1 || product.popularity > 10)) problems.push(`${at}: popularity must be 1 to 10.`);
  });
  for (const field of ["logo", "coverImage"] as const) {
    if (raw[field] !== undefined && (typeof raw[field] !== "string" || !/^https:\/\//.test(raw[field] as string))) problems.push(`${field} must be an https link.`);
  }
  if (problems.length) {
    throw new AppError(problems.slice(0, 20).join(" "), 400, undefined, "DEMO_CATALOGUE_INVALID");
  }
  return {
    storeName: raw.storeName?.trim() || undefined,
    storeDescription: raw.storeDescription?.trim() || undefined,
    city: raw.city?.trim() || undefined,
    logo: raw.logo,
    coverImage: raw.coverImage,
    products: raw.products.map((product) => ({
      key: product.key,
      title: product.title.trim(),
      description: (product.description ?? "").trim(),
      priceMinor: product.priceMinor,
      costMinor: product.costMinor,
      weightGrams: product.weightGrams,
      category: product.category.trim(),
      stock: product.stock,
      images: product.images,
      popularity: product.popularity,
    })),
  };
}
