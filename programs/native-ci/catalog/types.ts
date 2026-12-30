export interface App {
  id: string;
  name: string;
  icon: string;
  apple: {label: "iOS" | "tvOS"; builds: AppleBuild[]}[];
  android: {label:string;version:string;add:string;config:string;apk?:string}[];
}

export interface AppleBuild {
  version: string;
  build: string;
  date: string;
  notes: string;
  install: string;
  expires?: string;
  size: number;
}
