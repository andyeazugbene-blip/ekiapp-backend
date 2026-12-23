export interface CreateProductInput {
  title: string;
  description?: string;
  priceAmount: number;
  costAmount?: number;
  costCurrency?: string;
  currency?: string;
  images?: string[];
  category?: string;
  stock?: number;
  weightGrams?: number;
  weightUnit?: string;
  /** The seller asked to keep it as a draft, even if it is complete. */
  asDraft?: boolean;
}

export interface UpdateProductInput {
  title?: string;
  description?: string | null;
  priceAmount?: number;
  costAmount?: number | null;
  costCurrency?: string | null;
  images?: string[];
  category?: string | null;
  stock?: number;
  weightGrams?: number | null;
  weightUnit?: string;
  /** Saves a draft without publishing it. No effect on a listing that is already live. */
  asDraft?: boolean;
}

export interface ListProductsQuery {
  category?: string;
  vendorId?: string;
  search?: string;
  sort?: "recommended" | "popular" | "newest";
  limit: number;
  cursor?: string;
}
