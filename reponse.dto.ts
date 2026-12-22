export interface IDailyStats {
  newUsers: number;
  searches: number;
  feedbacks: number;
  totalQueriesFromUniqueUsers: number;
  newUsersWhoMadeAQuery: number;
}

export interface IHourlyStats {
  searches: number;
  feedbacks: number;
  newUsers: number;
}

export interface IMonthlyStats {
  year: number;
  month: number;
  searches: number;
  total_searches: number;
  successful_searches: number;
  no_result_searches: number;
  failed_searches: number;
  feedbacks: number;
  newUsers: number;
  new_registered_users: number;
  newUsersWhoMadeAQuery: number;
  new_users_who_searched: number;
  totalQueriesFromUniqueUsers: number;
  unique_searching_users: number;
}
