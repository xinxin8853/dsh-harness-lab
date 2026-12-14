import { netFetch } from "./net-env";

async function testFetch(): Promise<void> {
  const url = "https://jsonplaceholder.typicode.com/todos/1";
  try {
    console.log("正在尝试获取网页...");
    const response = await netFetch(url);

    console.log("Fetch 成功！状态码:", response.status);
    console.log("返回数据:", await response.text());
  } catch (error) {
    console.error("请求失败:", error);
  }
}

testFetch();
