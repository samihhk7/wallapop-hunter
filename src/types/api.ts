export interface ScrapedItem {
  title: string;
  price: string;
  image: string;
  url: string;
  views: number;
  likes: number;
  is_hot: boolean;
  is_reserved: boolean;
  time_ago: string;
  minutes_ago: number;
  description: string;
  sellerName: string;
  sellerRating: number;
  sellerReviews: number;
}

export interface ScanProgressEvent {
  message: string;
  percent: number;
}

export interface VaultItem {
  description: string;
  date: string;
  quarter: string;
  units: number;
  purchasePrice: number;
  parts?: number;
  resellPrice: number;
  profit: number;
  status: string;
}
