export interface App {
  id: string;
  name: string;
  icon: string;
  ios: {version:string;build:string;date:string;notes:string;install:string;expires:string;size:number}[];
  android?: {version:string;add:string;config:string;repository:string;apk:string};
}
