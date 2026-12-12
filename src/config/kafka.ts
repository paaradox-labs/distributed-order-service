import { Consumer, EachMessagePayload, Kafka, KafkaConfig, Producer } from "kafkajs"
import { MessageBroker } from "../types/broker.js";
import { handleProductUpdate } from "../productCache/productUpdateHandler.js";
import { handleToppingUpdate } from "../toppingCache/toppingUpdateHandler.js";
import config from "config";
import fs from "fs";

function buildSsl(): KafkaConfig["ssl"] {
    if (config.has("kafka.ssl.caPath")) {
        try {
            const caPath = config.get<string>("kafka.ssl.caPath");
            if (caPath) return { ca: [fs.readFileSync(caPath, "utf-8")] };
        } catch {
            // fall through to ssl:true (public CA, e.g. Confluent)
        }
    }
    return true;
}

function buildSasl(): KafkaConfig["sasl"] {
    const mechanism = config.has("kafka.sasl.mechanism")
        ? config.get<string>("kafka.sasl.mechanism")
        : "plain";
    const username = config.get<string>("kafka.sasl.username");
    const password = config.get<string>("kafka.sasl.password");
    if (mechanism === "scram-sha-256") return { mechanism: "scram-sha-256", username, password };
    if (mechanism === "scram-sha-512") return { mechanism: "scram-sha-512", username, password };
    return { mechanism: "plain", username, password };
}

export class KafkaBroker implements MessageBroker {
    private consumer: Consumer
    private producer: Producer

    constructor(clientId: string, brokers: string[]){
        let kafkaConfig: KafkaConfig  = ({
            clientId,
            brokers
        })

        if(process.env.NODE_ENV === "production"){
            kafkaConfig = {
                ...kafkaConfig,
                ssl: buildSsl(),
                connectionTimeout: 45000,
                sasl: buildSasl()
            }
        }

        const kafka = new Kafka(kafkaConfig);

        this.producer = kafka.producer({})
        this.consumer = kafka.consumer({
            groupId: clientId
        })
    }
        
    /**
     *  Connect the Consumer
     */
    async connectConsumer(){
        await this.consumer.connect()
    }

    /**
     * Connect the Producer
     */
    async connectProducer(){
        await this.producer.connect()
    }

    /**
     * Disconnect the Consumer 
     */
    async disconnectConsumer(){
        await this.consumer.disconnect()
    }

     /**
     * Disconnect the Producer
     */
    async disconnectProducer(){
        if(this.producer){
            await this.producer.disconnect()
        }
    }

    /**
   *
   * @param topic - the topic to send the message to
   * @param message - The message to send
   * @throws {Error} - When the producer is not connected
   */
  async sendMessage(topic: string, message: string, key: string) {
    const data: {value: string, key?: string} = {
         value: message
    }
    if(key){
        data.key = key
    }
    await this.producer.send({
      topic,
      messages: [data],
    });
  }


    async consumeMessage(topics: string[], fromBeginning: boolean = false){
        
        await this.consumer.subscribe({
            topics,
            fromBeginning
        })
        

        await this.consumer.run({
            eachMessage: async({topic, partition, message}: EachMessagePayload) => {
                if (!message.value) return;
                const rawValue = message.value.toString();
                try {
                    switch(topic) {
                        case "product":
                            await handleProductUpdate(rawValue)
                            return
                        case "topping":
                            await handleToppingUpdate(rawValue)
                            return
                        default:
                            return
                    }
                } catch (err) {
                    console.error(`Failed to handle ${topic} message on partition ${partition}`, err instanceof Error ? err.message : String(err));
                }                
            }
        })
    }
}