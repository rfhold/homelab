import * as pulumi from "@pulumi/pulumi";
import { deleteAddressRecord, getAddressRecords, setAddressRecord, TechnitiumClientConfig } from "./client";

export interface TechnitiumAddressRecordResourceInputs {
  serverUrl: pulumi.Input<string>;
  adminPassword: pulumi.Input<string>;
  zoneName: pulumi.Input<string>;
  domain: pulumi.Input<string>;
  address: pulumi.Input<string>;
  ttl: pulumi.Input<number>;
}

interface TechnitiumAddressRecordInputs {
  serverUrl: string;
  adminPassword: string;
  zoneName: string;
  domain: string;
  address: string;
  ttl: number;
}

function clientFor(props: TechnitiumAddressRecordInputs): TechnitiumClientConfig {
  return { serverUrl: props.serverUrl, adminPassword: props.adminPassword };
}

function outputsFor(props: TechnitiumAddressRecordInputs): TechnitiumAddressRecordInputs {
  const { serverUrl, adminPassword, zoneName, domain, address, ttl } = props;
  return { serverUrl, adminPassword, zoneName, domain, address, ttl };
}

export class TechnitiumAddressRecordProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: TechnitiumAddressRecordInputs): Promise<pulumi.dynamic.CreateResult<TechnitiumAddressRecordInputs>> {
    await setAddressRecord(clientFor(inputs), inputs.zoneName, inputs.domain, inputs.address, inputs.ttl);
    return { id: inputs.domain, outs: outputsFor(inputs) };
  }

  async diff(
    _id: string,
    olds: TechnitiumAddressRecordInputs,
    news: TechnitiumAddressRecordInputs,
  ): Promise<pulumi.dynamic.DiffResult> {
    const replaces: string[] = [];
    if (olds.zoneName !== news.zoneName) replaces.push("zoneName");
    if (olds.domain !== news.domain) replaces.push("domain");
    return {
      changes: replaces.length > 0 || olds.address !== news.address || olds.ttl !== news.ttl ||
        olds.serverUrl !== news.serverUrl || olds.adminPassword !== news.adminPassword,
      replaces,
      deleteBeforeReplace: true,
    };
  }

  async update(
    _id: string,
    _olds: TechnitiumAddressRecordInputs,
    news: TechnitiumAddressRecordInputs,
  ): Promise<pulumi.dynamic.UpdateResult<TechnitiumAddressRecordInputs>> {
    await setAddressRecord(clientFor(news), news.zoneName, news.domain, news.address, news.ttl);
    return { outs: outputsFor(news) };
  }

  async delete(_id: string, props: TechnitiumAddressRecordInputs): Promise<void> {
    const client = clientFor(props);
    const records = await getAddressRecords(client, props.zoneName, props.domain);
    if (records.some(record => record.address === props.address)) {
      await deleteAddressRecord(client, props.zoneName, props.domain, props.address);
    }
  }

  async read(
    id: string,
    props: TechnitiumAddressRecordInputs,
  ): Promise<pulumi.dynamic.ReadResult<TechnitiumAddressRecordInputs>> {
    const records = await getAddressRecords(clientFor(props), props.zoneName, props.domain);
    if (records.length === 0) return { id: undefined };
    return {
      id,
      props: {
        ...outputsFor(props),
        address: records.map(record => record.address).sort().join(","),
        ttl: records[0].ttl,
      },
    };
  }
}

export class TechnitiumAddressRecord extends pulumi.dynamic.Resource {
  public readonly domain!: pulumi.Output<string>;
  public readonly address!: pulumi.Output<string>;

  constructor(
    name: string,
    args: TechnitiumAddressRecordResourceInputs,
    opts?: pulumi.CustomResourceOptions,
  ) {
    super(new TechnitiumAddressRecordProvider(), name, { ...args }, opts, "technitium", "AddressRecord");
  }
}
