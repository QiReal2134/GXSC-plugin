/** Private, optional labels on a member's own campus card. */
export const campusFields = {
  grade: { label: '年级', max: 12, placeholder: '初二' },
  cohort: { label: '届别', max: 12, placeholder: '2028 届' },
  department: { label: '学部', max: 24, placeholder: '学部名称' },
  motto: { label: '座右铭', max: 80, placeholder: '写下你的青春宣言' },
} as const;

export type CampusCard = Record<keyof typeof campusFields, string>;

export interface CampusProfileData {
  card: CampusCard;
  lost: number;
  saved: number;
}
