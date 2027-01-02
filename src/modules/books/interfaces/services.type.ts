import { type IBookInfo } from '../../common/interfaces/api/book.info';

type SearchProviderService = {
  search(query: string, signal?: AbortSignal): Promise<IBookInfo[]>;
};

export type ApiCall = {
  name: string;
  service: SearchProviderService;
};
